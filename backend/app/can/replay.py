"""数据回放：读取 CAN 日志（.asc / .blf / .csv / .log / .trc），统计、按时间浏览、提取信号曲线，并按原时序回放到总线。"""
from __future__ import annotations

import hashlib
import math
import statistics
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import can
import canopen

from .decode import decode, risky_frame
from .session import frame_bits

SUPPORTED = (".asc", ".blf", ".csv", ".log", ".trc")
MAX_FRAMES = 2_000_000


class ReplayError(RuntimeError):
    pass


@dataclass
class LogFile:
    fid: str
    path: Path
    eds_path: str
    od: Any
    t: list[float] = field(default_factory=list)       # 相对时间（s）
    ids: list[int] = field(default_factory=list)
    ext: list[bool] = field(default_factory=list)
    fd: list[bool] = field(default_factory=list)
    brs: list[bool] = field(default_factory=list)
    rx: list[bool] = field(default_factory=list)
    data: list[bytes] = field(default_factory=list)
    truncated: bool = False
    _signals: dict[str, dict] | None = None
    _summary: dict | None = None

    @property
    def n(self) -> int:
        return len(self.t)


_cache: dict[str, LogFile] = {}
_lock = threading.Lock()


def load(path: Path, eds_path: str = "") -> LogFile:
    path = path.expanduser().resolve()
    if not path.is_file():
        raise ReplayError(f"文件不存在：{path}")
    if path.suffix.lower() not in SUPPORTED:
        raise ReplayError(f"不支持的格式：{path.suffix}（支持 {' '.join(SUPPORTED)}）")
    st = path.stat()
    fid = hashlib.sha1(f"{path}|{st.st_mtime}|{st.st_size}|{eds_path}".encode()).hexdigest()[:12]
    with _lock:
        if fid in _cache:
            return _cache[fid]
    od = None
    if eds_path:
        try:
            od = canopen.import_od(str(Path(eds_path).expanduser()), node_id=1)
        except Exception as e:  # noqa: BLE001
            raise ReplayError(f"EDS 解析失败：{e}") from e
    lf = LogFile(fid, path, eds_path, od)
    t0 = None
    try:
        for m in can.LogReader(str(path)):
            if m.is_error_frame:
                continue
            if t0 is None:
                t0 = m.timestamp
            lf.t.append(m.timestamp - t0)
            lf.ids.append(m.arbitration_id)
            lf.ext.append(m.is_extended_id)
            lf.fd.append(bool(m.is_fd))
            lf.brs.append(bool(m.bitrate_switch))
            lf.rx.append(bool(getattr(m, "is_rx", True)))
            lf.data.append(bytes(m.data))
            if lf.n >= MAX_FRAMES:
                lf.truncated = True
                break
    except Exception as e:  # noqa: BLE001
        raise ReplayError(f"读取失败：{type(e).__name__}: {e}") from e
    with _lock:
        _cache[fid] = lf
        while len(_cache) > 8:  # 只留最近几个
            _cache.pop(next(iter(_cache)))
    return lf


def get(fid: str) -> LogFile:
    with _lock:
        lf = _cache.get(fid)
    if lf is None:
        raise ReplayError("文件没有加载（或已过期），请重新打开")
    return lf


# ------------------------------------------------------------------ 统计


def summary(lf: LogFile, bitrate: int = 1_000_000, data_bitrate: int = 5_000_000) -> dict:
    if lf._summary is not None:
        return lf._summary
    dur = lf.t[-1] if lf.n else 0.0
    per: dict[tuple[int, bool], list[float]] = {}
    for i in range(lf.n):
        per.setdefault((lf.ids[i], lf.rx[i]), []).append(lf.t[i])
    ids = []
    for (cid, rx), ts in sorted(per.items()):
        d = [b - a for a, b in zip(ts, ts[1:])]
        i0 = lf.ids.index(cid)
        dec = decode(cid, lf.data[i0], lf.od, lf.ext[i0])
        ids.append({
            "id": cid, "dir": "rx" if rx else "tx", "count": len(ts), "first": round(ts[0], 4), "last": round(ts[-1], 4),
            "period_ms": round(statistics.fmean(d) * 1000, 3) if d else None,
            "jitter_ms": round(statistics.pstdev(d) * 1000, 3) if len(d) > 1 else None,
            "min_ms": round(min(d) * 1000, 3) if d else None, "max_ms": round(max(d) * 1000, 3) if d else None,
            "kind": dec["kind"], "node": dec["node"],
        })
    # 负载时间线：最多 600 个时间桶
    bins = max(1, min(600, int(math.ceil(dur / 0.1)) if dur > 0 else 1))
    width = (dur / bins) if dur > 0 else 1.0
    busy = [0.0] * bins
    cnt = [0] * bins
    for i in range(lf.n):
        k = min(bins - 1, int(lf.t[i] / width)) if dur > 0 else 0
        busy[k] += frame_bits(len(lf.data[i]), lf.fd[i], lf.brs[i], bitrate, data_bitrate)
        cnt[k] += 1
    lf._summary = {
        "fid": lf.fid, "name": lf.path.name, "path": str(lf.path), "eds": Path(lf.eds_path).name if lf.eds_path else "",
        "frames": lf.n, "duration": round(dur, 4), "truncated": lf.truncated,
        "fd_frames": sum(lf.fd), "tx_frames": lf.n - sum(lf.rx), "ids": ids,
        "timeline": {"t": [round((k + 0.5) * width, 4) for k in range(bins)],
                     "load": [round(b / width * 100, 3) for b in busy], "fps": [round(c / width, 1) for c in cnt]},
        "risky": risky_in(lf, range(lf.n)),
    }
    return lf._summary


def risky_in(lf: LogFile, idxs) -> list[str]:
    """这些报文里会让电机动作的（回放到总线前要确认）。按 ID 去重。"""
    out: dict[int, str] = {}
    for i in idxs:
        if lf.ext[i] or lf.ids[i] in out:
            continue
        r = risky_frame(lf.ids[i], lf.data[i], lf.od)
        if r:
            out[lf.ids[i]] = f"0x{lf.ids[i]:03X}：{r}"
    return list(out.values())[:20]


def frames(lf: LogFile, t: float, before: int = 50, after: int = 150, ids: set[int] | None = None) -> dict:
    """时间 t 附近的报文（按 ID 过滤后取前 before 条、后 after 条）。"""
    import bisect

    idx = bisect.bisect_left(lf.t, t)
    sel_before, sel_after = [], []
    i = idx - 1
    while i >= 0 and len(sel_before) < before:
        if ids is None or lf.ids[i] in ids:
            sel_before.append(i)
        i -= 1
    i = idx
    while i < lf.n and len(sel_after) < after:
        if ids is None or lf.ids[i] in ids:
            sel_after.append(i)
        i += 1
    out = []
    for i in list(reversed(sel_before)) + sel_after:
        out.append({"i": i, "t": round(lf.t[i], 6), "id": lf.ids[i], "ext": lf.ext[i], "fd": lf.fd[i], "brs": lf.brs[i],
                    "dir": "rx" if lf.rx[i] else "tx", "len": len(lf.data[i]), "data": lf.data[i].hex(" ").upper(),
                    "dec": decode(lf.ids[i], lf.data[i], lf.od, lf.ext[i])})
    return {"cursor_index": idx, "frames": out}


# ------------------------------------------------------------------ 信号


def _signals(lf: LogFile) -> dict[str, dict]:
    """从 PDO 字段和 SDO 读应答里提取数值信号：key → {name, t[], v[]}。"""
    if lf._signals is not None:
        return lf._signals
    sig: dict[str, dict] = {}
    for i in range(lf.n):
        cid = lf.ids[i]
        if lf.ext[i]:
            continue
        fc = cid & 0x780
        if fc not in (0x180, 0x280, 0x380, 0x480, 0x200, 0x300, 0x400, 0x500, 0x580, 0x700, 0x080):
            continue
        d = decode(cid, lf.data[i], lf.od)
        node = d.get("node")
        if fc == 0x580:
            if isinstance(d.get("value"), (int, float)) and not isinstance(d.get("value"), bool):
                key = f"sdo:{node}:{d['index']:04X}:{d['sub']}"
                s = sig.setdefault(key, {"name": f"节点{node} SDO {d['text'].split(' = ')[0]}", "t": [], "v": [], "src": "SDO 读"})
                s["t"].append(lf.t[i])
                s["v"].append(float(d["value"]))
            continue
        if fc == 0x700:
            key = f"hb:{node}"
            s = sig.setdefault(key, {"name": f"节点{node} NMT 状态（心跳）", "t": [], "v": [], "src": "心跳"})
            s["t"].append(lf.t[i])
            s["v"].append(float(lf.data[i][0] & 0x7F) if lf.data[i] else math.nan)
            continue
        if fc == 0x080:
            key = f"emcy:{node}"
            s = sig.setdefault(key, {"name": f"节点{node} EMCY 错误码", "t": [], "v": [], "src": "EMCY"})
            s["t"].append(lf.t[i])
            s["v"].append(float(lf.data[i][0] | lf.data[i][1] << 8) if len(lf.data[i]) >= 2 else math.nan)
            continue
        for k, f in enumerate(d.get("fields") or []):
            if isinstance(f.get("value"), (int, float)) and not isinstance(f.get("value"), bool):
                key = f"pdo:{cid:03X}:{k}"
                s = sig.setdefault(key, {"name": f"{d['kind']} 节点{node} {f['name']}", "t": [], "v": [], "src": d["kind"]})
                s["t"].append(lf.t[i])
                s["v"].append(float(f["value"]))
    lf._signals = sig
    return sig


def signal_list(lf: LogFile) -> list[dict]:
    return [{"key": k, "name": s["name"], "src": s["src"], "count": len(s["t"]),
             "min": min(s["v"]) if s["v"] else None, "max": max(s["v"]) if s["v"] else None}
            for k, s in sorted(_signals(lf).items(), key=lambda kv: kv[1]["name"])]


def series(lf: LogFile, key: str, max_points: int = 2000) -> dict:
    s = _signals(lf).get(key)
    if s is None:
        raise ReplayError(f"没有这个信号：{key}")
    t, v = s["t"], s["v"]
    if len(t) > max_points:
        # 按时间分桶，每桶保留最小、最大值，保证尖峰不丢
        dur = (t[-1] - t[0]) or 1.0
        nb = max_points // 2
        buckets: dict[int, list[int]] = {}
        for i, ti in enumerate(t):
            buckets.setdefault(min(nb - 1, int((ti - t[0]) / dur * nb)), []).append(i)
        keep: list[int] = []
        for idxs in buckets.values():
            lo = min(idxs, key=lambda j: v[j])
            hi = max(idxs, key=lambda j: v[j])
            keep += sorted({lo, hi})
        keep.sort()
        t = [t[i] for i in keep]
        v = [v[i] for i in keep]
    return {"key": key, "name": s["name"], "t": [round(x, 6) for x in t], "v": v, "total": len(s["t"])}


# ------------------------------------------------------------------ 回放到总线


class Player:
    def __init__(self) -> None:
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()
        self._pause = threading.Event()
        self.state: dict = {"running": False}

    def start(self, lf: LogFile, speed: float, t0: float, t1: float, ids: set[int] | None, include_tx: bool, loop: bool) -> None:
        from .session import session

        if session.bus is None:
            raise ReplayError("先在「CAN 分析」里打开总线")
        if self._thread and self._thread.is_alive():
            raise ReplayError("已经在回放")
        if not 0.01 <= speed <= 100:
            raise ReplayError("倍速范围 0.01 ~ 100")
        sel = [i for i in range(lf.n) if t0 <= lf.t[i] <= t1 and (ids is None or lf.ids[i] in ids) and (include_tx or lf.rx[i])]
        if not sel:
            raise ReplayError("选定范围内没有报文")
        self._stop.clear()
        self._pause.clear()
        self.state = {"running": True, "paused": False, "fid": lf.fid, "name": lf.path.name, "speed": speed, "total": len(sel),
                      "sent": 0, "t": lf.t[sel[0]], "t0": t0, "t1": t1, "loops": 0, "error": ""}

        def run() -> None:
            try:
                while True:
                    start_wall = time.monotonic()
                    base = lf.t[sel[0]]
                    paused_total = 0.0
                    for i in sel:
                        if self._stop.is_set():
                            return
                        if self._pause.is_set():
                            p0 = time.monotonic()
                            while self._pause.is_set() and not self._stop.is_set():
                                time.sleep(0.05)
                            paused_total += time.monotonic() - p0
                        due = start_wall + paused_total + (lf.t[i] - base) / speed
                        delay = due - time.monotonic()
                        if delay > 0:
                            self._stop.wait(delay)
                            if self._stop.is_set():
                                return
                        msg = can.Message(arbitration_id=lf.ids[i], data=lf.data[i], is_extended_id=lf.ext[i],
                                          is_fd=lf.fd[i], bitrate_switch=lf.brs[i] and lf.fd[i])
                        session.send(msg)
                        self.state["sent"] += 1
                        self.state["t"] = lf.t[i]
                    self.state["loops"] += 1
                    if not loop:
                        return
            except Exception as e:  # noqa: BLE001
                self.state["error"] = f"{type(e).__name__}: {e}"
            finally:
                self.state["running"] = False

        self._thread = threading.Thread(target=run, name="can-replay", daemon=True)
        self._thread.start()

    def pause(self, on: bool) -> None:
        if on:
            self._pause.set()
        else:
            self._pause.clear()
        self.state["paused"] = on

    def stop(self) -> None:
        self._stop.set()
        self._pause.clear()


player = Player()
