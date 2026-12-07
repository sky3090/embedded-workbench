"""CAN 会话：打开总线（模拟 / 虚拟 / ZLG / PCAN / slcan / socketcan / 自定义 python-can），
接收报文进环形缓冲、统计每个 ID、估算总线负载、维护 CANopen 节点状态、SDO 读写、录制、发送与周期发送。"""
from __future__ import annotations

import threading
import time
import uuid
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import can
import canopen

from ..config import DATA_DIR
from .decode import cia402_state, decode, emcy_class

LOGS_DIR = DATA_DIR / "can_logs"
LOGS_DIR.mkdir(parents=True, exist_ok=True)


class CanError(RuntimeError):
    pass


@dataclass
class Config:
    interface: str = "sim"          # sim / virtual / zlgcan / pcan / slcan / socketcan / kvaser / custom
    channel: str = ""
    bitrate: int = 1_000_000
    fd: bool = False
    data_bitrate: int = 5_000_000
    eds_path: str = ""
    sim_node_id: int = 1
    # ZLG（zlgcan 插件，仅 Windows）
    zlg_device_type: int = 41       # 41 USBCANFD-200U / 42 USBCANFD-100U / 43 USBCANFD-MINI / 4 USBCAN-II
    zlg_device_index: int = 0
    zlg_channel: int = 0
    zlg_libpath: str = "library/"
    zlg_resistance: bool = True
    extra: dict = field(default_factory=dict)  # custom：直接传给 can.Bus 的参数


def frame_bits(dlc_len: int, fd: bool, brs: bool, nom: int, data: int) -> float:
    """估算一帧占用总线的时间（秒），含约 20% 位填充。"""
    if not fd:
        return (47 + 8 * dlc_len) * 1.2 / nom
    arb = 30 * 1.2 / nom
    payload_bits = (8 * dlc_len + (21 if dlc_len > 16 else 17) + 10) * 1.2
    return arb + payload_bits / (data if brs else nom)


class CanSession:
    def __init__(self) -> None:
        self.lock = threading.RLock()
        self.bus: can.BusABC | None = None
        self.notifier: can.Notifier | None = None
        self.net: canopen.Network | None = None
        self.sim = None
        self.cfg = Config()
        self.od = None
        self.frames: deque[dict] = deque(maxlen=50000)
        self.seq = 0
        self.t0 = 0.0
        self.ids: dict[tuple[int, str], dict] = {}
        self.nodes: dict[int, dict] = {}
        self.load_window: deque[tuple[float, float]] = deque()
        self.err_count = 0
        self.rx_count = 0
        self.tx_count = 0
        self.logger: can.Listener | None = None
        self.log_path: Path | None = None
        self.periodic: dict[str, dict] = {}
        self.error = ""

    # ------------------------------------------------------------ 打开 / 关闭
    def open(self, cfg: Config) -> None:
        with self.lock:
            self.close()
            self.cfg = cfg
            self.od = None
            if cfg.eds_path:
                p = Path(cfg.eds_path).expanduser()
                if not p.is_file():
                    raise CanError(f"EDS 不存在：{p}")
                try:
                    self.od = canopen.import_od(str(p), node_id=cfg.sim_node_id)
                except Exception as e:  # noqa: BLE001
                    raise CanError(f"EDS 解析失败：{e}") from e
            try:
                self.bus = self._make_bus(cfg)
            except Exception as e:  # noqa: BLE001
                raise CanError(f"打开 CAN 失败：{type(e).__name__}: {e}") from e
            # 自己发的报文也记到 trace（canopen 的 SDO 客户端直接调 bus.send）
            orig_send = self.bus.send

            def send(msg, timeout=None, **kw):
                orig_send(msg, timeout, **kw)
                self._record(msg, "tx")
                if self.logger:  # 录制文件里也要有自己发出的报文
                    msg.timestamp = time.time()
                    msg.is_rx = False
                    self.logger.on_message_received(msg)

            self.bus.send = send  # type: ignore[method-assign]
            self.net = canopen.Network(self.bus)
            self.frames.clear()
            self.ids.clear()
            self.nodes.clear()
            self.load_window.clear()
            self.seq = self.err_count = self.rx_count = self.tx_count = 0
            self.t0 = time.monotonic()
            self.error = ""
            self.notifier = can.Notifier(self.bus, [self._on_rx, *self.net.listeners], timeout=0.1)
            self.net.notifier = self.notifier
            if cfg.interface == "sim":
                from .sim import SimDrive

                if self.od is None:
                    raise CanError("模拟节点需要 EDS 文件")
                self.sim = SimDrive(self._sim_channel, canopen.import_od(cfg.eds_path, node_id=cfg.sim_node_id), cfg.sim_node_id)

    def _make_bus(self, cfg: Config) -> can.BusABC:
        if cfg.interface in ("sim", "virtual"):
            self._sim_channel = cfg.channel or f"wb-{uuid.uuid4().hex[:6]}"
            return can.Bus(interface="virtual", channel=self._sim_channel, receive_own_messages=False)
        if cfg.interface == "zlgcan":
            try:
                import zlgcan.zlgcan  # noqa: F401  注册 interface="zlgcan"
            except ImportError as e:
                raise CanError("没有安装 zlgcan（仅 Windows）：cd backend && uv add zlgcan；并下载 ZLG library 目录") from e
            cfgs = [{"bitrate": cfg.bitrate, "resistance": int(cfg.zlg_resistance)} | ({"dbitrate": cfg.data_bitrate} if cfg.fd else {})
                    for _ in range(cfg.zlg_channel + 1)]
            return can.Bus(interface="zlgcan", device_type=cfg.zlg_device_type, device_index=cfg.zlg_device_index,
                           libpath=cfg.zlg_libpath, configs=cfgs)
        kw: dict[str, Any] = {"interface": cfg.interface if cfg.interface != "custom" else cfg.extra.get("interface")}
        if cfg.channel:
            kw["channel"] = cfg.channel
        kw["bitrate"] = cfg.bitrate
        if cfg.fd:
            kw.update(fd=True, data_bitrate=cfg.data_bitrate)
        kw.update({k: v for k, v in cfg.extra.items() if k != "interface"})
        return can.Bus(**kw)

    def close(self) -> None:
        with self.lock:
            for pid in list(self.periodic):
                self.stop_periodic(pid)
            self.stop_record()
            if self.sim:
                self.sim.close()
                self.sim = None
            if self.notifier:
                self.notifier.stop()
                self.notifier = None
            if self.bus:
                try:
                    self.bus.shutdown()
                except Exception:  # noqa: BLE001
                    pass
                self.bus = None
            self.net = None

    @property
    def is_open(self) -> bool:
        return self.bus is not None

    # ------------------------------------------------------------ 接收
    def _on_rx(self, msg: can.Message) -> None:
        if self.cfg.interface == "zlgcan" and msg.channel is not None and msg.channel != self.cfg.zlg_channel:
            return
        self._record(msg, "rx")

    def _record(self, msg: can.Message, direction: str) -> None:
        now = time.monotonic()
        t = now - self.t0
        if msg.is_error_frame:
            self.err_count += 1
        data = bytes(msg.data)
        with self.lock:
            self.seq += 1
            if direction == "rx":
                self.rx_count += 1
            else:
                self.tx_count += 1
            f = {"seq": self.seq, "t": round(t, 6), "id": msg.arbitration_id, "ext": msg.is_extended_id, "fd": msg.is_fd,
                 "brs": msg.bitrate_switch, "len": len(data), "data": data.hex(" ").upper(), "dir": direction,
                 "err": msg.is_error_frame}
            self.frames.append(f)
            key = (msg.arbitration_id, direction)
            st = self.ids.get(key)
            if st is None:
                st = self.ids[key] = {"id": msg.arbitration_id, "ext": msg.is_extended_id, "dir": direction, "count": 0,
                                      "last_t": t, "period_ms": None, "data": ""}
            else:
                dt = (t - st["last_t"]) * 1000
                st["period_ms"] = dt if st["period_ms"] is None else st["period_ms"] * 0.8 + dt * 0.2
                st["last_t"] = t
            st["count"] += 1
            st["data"] = f["data"]
            st["fd"] = msg.is_fd
            self.load_window.append((now, frame_bits(len(data), msg.is_fd, msg.bitrate_switch, self.cfg.bitrate, self.cfg.data_bitrate)))
            while self.load_window and now - self.load_window[0][0] > 1.0:
                self.load_window.popleft()
            if not msg.is_extended_id and not msg.is_error_frame:
                self._track_canopen(msg.arbitration_id, data, t)

    def _track_canopen(self, cid: int, data: bytes, t: float) -> None:
        fc, nid = cid & 0x780, cid & 0x7F
        if not nid:
            return
        if fc == 0x700 and data:
            n = self.nodes.setdefault(nid, {"node": nid, "emcy": []})
            n["nmt"] = data[0] & 0x7F
            n["last_hb"] = t
        elif fc == 0x080 and len(data) >= 3:
            n = self.nodes.setdefault(nid, {"node": nid, "emcy": []})
            code = data[0] | data[1] << 8
            n["emcy"] = ([{"t": t, "code": code, "class": emcy_class(code), "reg": data[2], "data": data[3:].hex(" ").upper()}] + n["emcy"])[:20]
            n["error_register"] = data[2]
        elif fc in (0x180, 0x280, 0x380, 0x480, 0x580):
            d = decode(cid, data, self.od)
            for fld in d.get("fields", []) or []:
                if fld.get("index") == 0x6041 and isinstance(fld.get("value"), int):
                    self._set_sw(nid, fld["value"], t)
                if fld.get("index") == 0x6061 and isinstance(fld.get("value"), int):
                    self.nodes.setdefault(nid, {"node": nid, "emcy": []})["mode"] = fld["value"]
            if d.get("index") == 0x6041 and isinstance(d.get("value"), int):
                self._set_sw(nid, d["value"], t)

    def _set_sw(self, nid: int, sw: int, t: float) -> None:
        n = self.nodes.setdefault(nid, {"node": nid, "emcy": []})
        n["statusword"] = sw
        n["cia402"] = cia402_state(sw)
        n["sw_t"] = t

    # ------------------------------------------------------------ 查询
    def frames_after(self, after: int, limit: int = 2000) -> list[dict]:
        with self.lock:
            out = [f for f in self.frames if f["seq"] > after][-limit:]
        for f in out:
            if "dec" not in f:
                f["dec"] = decode(f["id"], bytes.fromhex(f["data"].replace(" ", "")), self.od, f["ext"]) if not f["err"] else {"kind": "错误帧", "node": None, "text": ""}
        return out

    def id_table(self) -> list[dict]:
        with self.lock:
            rows = [dict(v) for v in self.ids.values()]
        for r in rows:
            r["dec"] = decode(r["id"], bytes.fromhex(r["data"].replace(" ", "")), self.od, r["ext"])
            if r["period_ms"] is not None:
                r["period_ms"] = round(r["period_ms"], 2)
        return sorted(rows, key=lambda r: (r["id"], r["dir"]))

    def status(self) -> dict:
        with self.lock:
            busy = sum(b for _, b in self.load_window)
            return {
                "open": self.is_open, "config": self.cfg.__dict__, "error": self.error,
                "eds": Path(self.cfg.eds_path).name if self.od is not None else "",
                "uptime": round(time.monotonic() - self.t0, 1) if self.is_open else 0,
                "rx": self.rx_count, "tx": self.tx_count, "errors": self.err_count,
                "fps": len(self.load_window), "load": round(min(1.0, busy) * 100, 1),
                "recording": str(self.log_path.name) if self.log_path else "",
                "periodic": [{"id": k, **{x: y for x, y in v.items() if x != "task"}} for k, v in self.periodic.items()],
                "nodes": sorted(self.nodes.values(), key=lambda n: n["node"]),
                "sim": bool(self.sim),
            }

    # ------------------------------------------------------------ 发送
    def _require(self) -> can.BusABC:
        if self.bus is None:
            raise CanError("CAN 未打开")
        return self.bus

    def make_msg(self, can_id: int, data: bytes, ext: bool = False, fd: bool = False, brs: bool = False) -> can.Message:
        if not fd and len(data) > 8:
            raise CanError("经典 CAN 最多 8 字节")
        if fd and len(data) > 64:
            raise CanError("CAN FD 最多 64 字节")
        if (not ext and can_id > 0x7FF) or can_id > 0x1FFFFFFF:
            raise CanError("ID 超出范围")
        return can.Message(arbitration_id=can_id, data=data, is_extended_id=ext, is_fd=fd, bitrate_switch=brs and fd,
                           channel=self.cfg.zlg_channel if self.cfg.interface == "zlgcan" else None)

    def send(self, msg: can.Message) -> None:
        self._require().send(msg)

    def start_periodic(self, msg: can.Message, period_ms: float) -> str:
        bus = self._require()
        if period_ms < 1:
            raise CanError("周期至少 1 ms")
        pid = uuid.uuid4().hex[:8]
        stop = threading.Event()

        def loop():
            nxt = time.monotonic()
            while not stop.is_set():
                try:
                    bus.send(msg)
                except Exception:  # noqa: BLE001
                    pass
                nxt += period_ms / 1000
                stop.wait(max(0.0, nxt - time.monotonic()))

        th = threading.Thread(target=loop, name=f"can-periodic-{pid}", daemon=True)
        self.periodic[pid] = {"task": stop, "can_id": msg.arbitration_id, "data": bytes(msg.data).hex(" ").upper(), "period_ms": period_ms}
        th.start()
        return pid

    def stop_periodic(self, pid: str) -> None:
        p = self.periodic.pop(pid, None)
        if p:
            p["task"].set()

    # ------------------------------------------------------------ CANopen
    def nmt(self, node_id: int, cmd: int) -> None:
        self.send(self.make_msg(0x000, bytes([cmd, node_id])))

    def _remote(self, node_id: int):
        if self.net is None:  # Network 是节点字典，空的时候布尔值为 False
            raise CanError("CAN 未打开")
        if node_id not in self.net.nodes:
            self.net.add_node(canopen.RemoteNode(node_id, self.od if self.od is not None else canopen.ObjectDictionary()))
        return self.net.nodes[node_id]

    def sdo_read(self, node_id: int, index: int, sub: int) -> dict:
        node = self._remote(node_id)
        try:
            raw = node.sdo.upload(index, sub)
        except canopen.SdoAbortedError as e:
            raise CanError(f"SDO 中止：0x{e.code:08X} {e}") from e
        except canopen.SdoCommunicationError as e:
            raise CanError(f"SDO 无应答：{e}") from e
        from .decode import decode_value, explain, obj_name

        val = decode_value(self.od, index, sub, raw)
        return {"index": index, "sub": sub, "name": obj_name(self.od, index, sub), "raw": raw.hex(" ").upper(), "value": val, "note": explain(index, val)}

    def sdo_write(self, node_id: int, index: int, sub: int, value: str) -> dict:
        node = self._remote(node_id)
        from .decode import _var

        var = _var(self.od, index, sub)
        try:
            if var is not None:
                v: Any = value
                if var.data_type in (canopen.objectdictionary.REAL32, canopen.objectdictionary.REAL64):
                    v = float(value)
                elif var.data_type not in (canopen.objectdictionary.VISIBLE_STRING, canopen.objectdictionary.OCTET_STRING,
                                           canopen.objectdictionary.UNICODE_STRING, canopen.objectdictionary.DOMAIN):
                    v = int(str(value), 0)
                raw = var.encode_raw(v) if not isinstance(v, str) else v.encode()
            else:
                raw = bytes.fromhex(value.replace(" ", ""))
        except (ValueError, TypeError) as e:
            raise CanError(f"值无法转换：{e}") from e
        try:
            node.sdo.download(index, sub, raw)
        except canopen.SdoAbortedError as e:
            raise CanError(f"SDO 中止：0x{e.code:08X} {e}") from e
        except canopen.SdoCommunicationError as e:
            raise CanError(f"SDO 无应答：{e}") from e
        return self.sdo_read(node_id, index, sub)

    def od_entries(self) -> list[dict]:
        if self.od is None:
            return []
        out = []
        for index in sorted(self.od.keys()) if hasattr(self.od, "keys") else []:
            if not isinstance(index, int):
                continue
            obj = self.od[index]
            if type(obj).__name__ == "ODVariable":
                out.append({"index": index, "sub": 0, "name": obj.name, "access": obj.access_type, "type": obj.data_type})
            else:
                for sub in obj.subindices:
                    v = obj[sub]
                    out.append({"index": index, "sub": sub, "name": f"{obj.name}.{v.name}", "access": v.access_type, "type": v.data_type})
        return out

    # ------------------------------------------------------------ 录制
    def start_record(self, fmt: str = "asc") -> str:
        self._require()
        if self.logger:
            raise CanError("已经在录制")
        if fmt not in ("asc", "blf", "csv", "log"):
            raise CanError("格式只支持 asc / blf / csv / log")
        self.log_path = LOGS_DIR / f"can_{time.strftime('%Y%m%d_%H%M%S')}.{fmt}"
        self.logger = can.Logger(str(self.log_path))
        assert self.notifier is not None
        self.notifier.add_listener(self.logger)
        return self.log_path.name

    def stop_record(self) -> str:
        name = ""
        if self.logger:
            if self.notifier:
                try:
                    self.notifier.remove_listener(self.logger)
                except ValueError:
                    pass
            self.logger.stop()
            name = self.log_path.name if self.log_path else ""
            self.logger = None
            self.log_path = None
        return name

    def sim_fault(self, code: int) -> None:
        if not self.sim:
            raise CanError("当前不是模拟模式")
        self.sim.inject_fault(code)


session = CanSession()
