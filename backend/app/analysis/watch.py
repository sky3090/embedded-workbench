"""变量监视：后台线程按间隔批量读 ELF 变量，另外可以接 J-Scope 的 RTT 二进制流。

每个项目最多一个监视会话。数据放在内存环形缓冲里（每个数据流最多 CAP 个点），页面按序号增量拉取；
打开“记录”时同时写 CSV（data/watch_logs），完整保留，不受页面拉取的抽样影响。
"""
from __future__ import annotations

import math
import statistics
import threading
import time
from array import array
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any

from ..config import DATA_DIR
from ..hardware import elfsyms
from ..hardware.backends import HardwareError
from ..hardware.service import HardwareSession
from .jscope import JScopeDecoder, JScopeFormat

LOGS_DIR = DATA_DIR / "watch_logs"
CAP = 300_000            # 每个数据流在内存里保留的点数
MAX_LEAVES = 256


class WatchError(RuntimeError):
    pass


def _num(v: Any) -> float:
    if isinstance(v, bool):
        return float(v)
    if isinstance(v, (int, float)):
        return float(v)
    if isinstance(v, str):   # 枚举："3 (STATE_RUN)"
        try:
            return float(int(v.split()[0]))
        except ValueError:
            return math.nan
    return math.nan


class Stream:
    """一个时间基的数据：t + 若干列。序号从 0 开始单调递增，前面的旧点会被丢掉。"""

    def __init__(self, key: str, names: list[str]):
        self.key = key
        self.names = names
        self.t = array("d")
        self.cols = [array("d") for _ in names]
        self.base = 0
        self.lock = threading.Lock()
        self.csv = None
        self.csv_path: Path | None = None
        self._csv_flush = 0.0

    @property
    def seq(self) -> int:
        return self.base + len(self.t)

    def extend(self, rows: list[tuple[float, list[float]]]) -> None:
        if not rows:
            return
        with self.lock:
            for t, vals in rows:
                self.t.append(t)
                for c, v in zip(self.cols, vals):
                    c.append(v)
            over = len(self.t) - CAP
            if over > CAP // 10:      # 攒够一批再删，避免每次都搬内存
                del self.t[:over]
                for c in self.cols:
                    del c[:over]
                self.base += over
            if self.csv:
                self.csv.write("".join(f"{t:.6f}," + ",".join("" if math.isnan(v) else repr(v) for v in vals) + "\n"
                                       for t, vals in rows))
                now = time.monotonic()
                if now - self._csv_flush > 1:
                    self.csv.flush()
                    self._csv_flush = now

    def after(self, seq: int, max_points: int) -> dict:
        with self.lock:
            end = self.seq
            start = max(seq, self.base)
            gap = start > seq and seq > 0
            if end - start > max_points:      # 页面跟不上：只给最新的一段
                start = end - max_points
                gap = True
            i0, i1 = start - self.base, end - self.base
            return {"key": self.key, "names": self.names, "seq": end, "gap": gap,
                    "t": [round(x, 6) for x in self.t[i0:i1]],
                    "cols": [[None if math.isnan(v) else v for v in c[i0:i1]] for c in self.cols]}

    def stats(self, window_s: float) -> dict[str, dict]:
        with self.lock:
            if not self.t:
                return {}
            t_end = self.t[-1]
            # t 单调：二分找窗口起点
            lo, hi = 0, len(self.t)
            while lo < hi:
                mid = (lo + hi) // 2
                if self.t[mid] < t_end - window_s:
                    lo = mid + 1
                else:
                    hi = mid
            out = {}
            for name, c in zip(self.names, self.cols):
                vals = [v for v in c[lo:] if not math.isnan(v)]
                if not vals:
                    continue
                out[name] = {"count": len(vals), "last": vals[-1], "min": min(vals), "max": max(vals),
                             "mean": statistics.fmean(vals), "std": statistics.pstdev(vals) if len(vals) > 1 else 0.0,
                             "window_s": round(t_end - self.t[lo], 3)}
            return out

    def start_csv(self, path: Path) -> None:
        with self.lock:
            self.csv_path = path
            self.csv = open(path, "w", encoding="utf-8", newline="")
            self.csv.write("t_s," + ",".join(self.names) + "\n")

    def stop_csv(self) -> None:
        with self.lock:
            if self.csv:
                self.csv.close()
            self.csv = None


@dataclass
class WatchConfig:
    vars: list[str] = field(default_factory=list)   # 用户写的路径，结构体/数组会展开
    interval_ms: int = 50
    jscope_channel: int = -1                          # -1：不接 J-Scope
    jscope_format: str = ""                           # 空：用通道名
    jscope_names: list[str] = field(default_factory=list)


class WatchSession:
    def __init__(self, hw: HardwareSession, cfg: WatchConfig):
        if hw.syms is None:
            raise WatchError("还没有加载 ELF")
        self.hw = hw
        self.cfg = cfg
        self.cfg.interval_ms = max(5, min(int(cfg.interval_ms), 10_000))
        leaves: list[elfsyms.Leaf] = []
        self.errors: dict[str, str] = {}
        for p in cfg.vars:
            try:
                got = hw.syms.leaves(p, limit=128)
            except (KeyError, ValueError) as e:
                raise WatchError(str(e).strip("'\"")) from e
            if not got:
                raise WatchError(f"{p}：没有可读的基本类型成员（位域暂不支持）")
            leaves += [lf for lf in got if lf.path not in {x.path for x in leaves}]
        if len(leaves) > MAX_LEAVES:
            raise WatchError(f"展开后有 {len(leaves)} 个变量，最多 {MAX_LEAVES} 个：少选一些结构体或数组")
        self.leaves = leaves
        self.t0 = time.monotonic()
        self.started_at = datetime.now()
        self.streams: dict[str, Stream] = {}
        if leaves:
            self.streams["mem"] = Stream("mem", [lf.path for lf in leaves])
        self.jfmt: JScopeFormat | None = None
        self._jdec: JScopeDecoder | None = None
        self._jt0: tuple[float, int] | None = None   # (主机时间, 目标时间戳) 对齐点
        self._jlast = 0.0
        self.jscope_resync = 0
        if cfg.jscope_channel >= 0:
            spec = cfg.jscope_format.strip()
            if not spec:
                chans = {c["index"]: c["name"] for c in hw.rtt_channels()}
                spec = chans.get(cfg.jscope_channel, "")
                if not spec.lower().startswith("jscope_"):
                    raise WatchError(f"RTT 通道 {cfg.jscope_channel} 的名字是「{spec or '?'}」，不是 J-Scope 格式；请手动填格式（如 t4i2i2）")
            try:
                self.jfmt = JScopeFormat(spec)
            except ValueError as e:
                raise WatchError(str(e)) from e
            names = [n.strip() for n in cfg.jscope_names if n.strip()]
            names = (names + [f"js{i}" for i in range(len(names), self.jfmt.value_count)])[: self.jfmt.value_count]
            self.streams["jscope"] = Stream("jscope", names)
            self._jdec = JScopeDecoder(self.jfmt)
        if not self.streams:
            raise WatchError("没有选变量，也没有接 J-Scope")
        self.state = "running"
        self.error = ""
        self.rounds = 0
        self.read_ms = 0.0          # 最近一次批量读耗时
        self._rate: list[float] = []
        self._stop = threading.Event()
        if self._jdec:
            hw.rtt_subscribe(self._on_rtt)
        self._thread = threading.Thread(target=self._loop, name=f"watch-{hw.project_id}", daemon=True)
        self._thread.start()

    # ------------------------------------------------------------ 采样
    def _on_rtt(self, channel: int, data: bytes) -> None:
        if channel != self.cfg.jscope_channel or self._jdec is None:
            return
        frames = self._jdec.feed(data)
        if not frames:
            return
        now = time.monotonic() - self.t0
        rows = []
        if frames[0][0] is not None:
            if self._jt0 is None:
                self._jt0 = (now, frames[0][0])
            h0, ts0 = self._jt0
            last = frames[-1][0]
            # 目标时间戳和主机时间差太多（时间戳单位不是 us、目标复位、长时间丢帧）：以这一批的最后一帧重新对齐
            if abs(h0 + (last - ts0) / 1e6 - now) > 1.0:  # type: ignore[operator]
                self._jt0 = (now, last)  # type: ignore[assignment]
                h0, ts0 = self._jt0
                self.jscope_resync += 1
            rows = [(h0 + (ts - ts0) / 1e6, vals) for ts, vals in frames]   # type: ignore[operator]
        else:
            # 没有时间戳：把这批帧均匀摊到上次到达和这次到达之间
            prev = self._jlast or now
            n = len(frames)
            rows = [(prev + (now - prev) * (i + 1) / n, vals) for i, (_, vals) in enumerate(frames)]
        self._jlast = now
        self.streams["jscope"].extend(rows)

    def _loop(self) -> None:
        interval = self.cfg.interval_ms / 1000
        tick = interval if self.leaves else min(interval, 0.01)
        nxt = time.monotonic()
        while not self._stop.is_set():
            try:
                if self.leaves:
                    t_read = time.monotonic()
                    vals = self.hw.read_leaves(self.leaves)
                    self.read_ms = (time.monotonic() - t_read) * 1000
                    row = []
                    for lf, v in zip(self.leaves, vals):
                        if isinstance(v, Exception):
                            self.errors[lf.path] = str(v)
                            row.append(math.nan)
                        else:
                            row.append(_num(v))
                    self.streams["mem"].extend([(t_read - self.t0, row)])
                if self._jdec:
                    for _ in range(32):          # 缓冲里攒得多就连续读，直到读空
                        if len(self.hw.rtt_pull(self.cfg.jscope_channel)) < 4096:
                            break
                self.rounds += 1
                if self.state != "running":
                    self.state, self.error = "running", ""
            except Exception as e:  # noqa: BLE001  连接断了：报错后每秒重试
                self.state, self.error = "error", str(e)
                self._stop.wait(1.0)
                nxt = time.monotonic()
                continue
            nxt += tick
            delay = nxt - time.monotonic()
            if delay < -tick * 5:      # 落后太多（读得比间隔慢）：不追，从现在重新计时
                nxt = time.monotonic()
                delay = 0
            self._stop.wait(max(0.0, delay))

    def stop(self) -> None:
        self._stop.set()
        if self._jdec:
            self.hw.rtt_unsubscribe(self._on_rtt)
        self._thread.join(timeout=3)
        for s in self.streams.values():
            s.stop_csv()
        self.state = "stopped"

    # ------------------------------------------------------------ 记录
    @property
    def recording(self) -> list[str]:
        return [s.csv_path.name for s in self.streams.values() if s.csv and s.csv_path]

    def record(self, on: bool, label: str = "") -> list[str]:
        if on and not self.recording:
            LOGS_DIR.mkdir(parents=True, exist_ok=True)
            stamp = datetime.now().strftime("%Y%m%d_%H%M%S")
            safe = "".join(c for c in label if c.isalnum() or c in "-_")[:40]
            for s in self.streams.values():
                s.start_csv(LOGS_DIR / f"watch_{stamp}_p{self.hw.project_id}_{s.key}{'_' + safe if safe else ''}.csv")
        elif not on:
            for s in self.streams.values():
                s.stop_csv()
        return self.recording

    # ------------------------------------------------------------ 查询
    def status(self) -> dict:
        elapsed = time.monotonic() - self.t0
        return {
            "project_id": self.hw.project_id,
            "state": self.state,
            "error": self.error,
            "interval_ms": self.cfg.interval_ms,
            "vars": self.cfg.vars,
            "leaves": [{"path": lf.path, "type": lf.type.describe(), "addr": f"0x{lf.addr:08X}",
                        "enum": {str(k): v for k, v in lf.type.enumerators.items()} or None} for lf in self.leaves],
            "jscope": {"channel": self.cfg.jscope_channel, "format": self.jfmt.spec, "frame": self.jfmt.frame,
                       "names": self.streams["jscope"].names, "resync": self.jscope_resync} if self.jfmt else None,
            "streams": {k: {"names": s.names, "seq": s.seq} for k, s in self.streams.items()},
            "rounds": self.rounds,
            "rate_hz": round(self.rounds / elapsed, 1) if elapsed > 0.5 else 0,
            "read_ms": round(self.read_ms, 2),
            "elapsed_s": round(elapsed, 1),
            "started_at": self.started_at.isoformat(timespec="seconds"),
            "recording": self.recording,
            "var_errors": self.errors,
        }

    def data(self, after: dict[str, int], max_points: int) -> dict:
        return {k: s.after(after.get(k, 0), max_points) for k, s in self.streams.items()}

    def stats(self, window_s: float) -> dict[str, dict]:
        out: dict[str, dict] = {}
        for s in self.streams.values():
            out.update(s.stats(window_s))
        return out


class WatchManager:
    def __init__(self) -> None:
        self.sessions: dict[int, WatchSession] = {}
        self._lock = threading.Lock()

    def start(self, hw: HardwareSession, cfg: WatchConfig) -> WatchSession:
        with self._lock:
            old = self.sessions.pop(hw.project_id, None)  # type: ignore[arg-type]
        if old:
            old.stop()
        s = WatchSession(hw, cfg)
        with self._lock:
            self.sessions[hw.project_id] = s  # type: ignore[index]
        return s

    def get(self, pid: int) -> WatchSession | None:
        return self.sessions.get(pid)

    def stop(self, pid: int) -> None:
        with self._lock:
            s = self.sessions.pop(pid, None)
        if s:
            s.stop()

    def stop_all(self) -> None:
        for pid in list(self.sessions):
            self.stop(pid)


watches = WatchManager()
