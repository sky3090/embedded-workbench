"""远程终端：后端（Windows 主机）上打开串口 / J-Link RTT / TCP，浏览器通过轮询收发。

- 每个连接一个会话，可以同时开多个（比如调试串口 + RTT）。
- 收到的原始字节按块存进环形缓冲（带序号和时间），页面按序号增量拉取，自己做解码和换行。
- 同时写一份带时间戳的文本日志到 data/term_logs/（去掉 ANSI 颜色），可下载。
- 串口 / TCP 断开（如 USB 转串口拔掉、板子复位导致 CDC 掉线）时自动重连。
"""
from __future__ import annotations

import base64
import codecs
import re
import socket
import threading
import time
import uuid
from collections import deque
from dataclasses import asdict, dataclass
from datetime import datetime
from pathlib import Path

from ..config import DATA_DIR

LOGS_DIR = DATA_DIR / "term_logs"
LOGS_DIR.mkdir(parents=True, exist_ok=True)

MAX_BUFFER = 8 * 1024 * 1024     # 每个会话在内存里保留的字节数
MAX_LOG = 200 * 1024 * 1024      # 单个日志文件上限，超过就停止记录（会话里提示）
ANSI = re.compile(rb"\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)|\x1b[@-Z\\-_]")


class TermError(RuntimeError):
    pass


@dataclass
class TermConfig:
    kind: str = "sim"             # sim / serial / rtt / tcp
    name: str = ""
    # 串口：port 也可以是 pyserial 的 URL，如 rfc2217://host:port、socket://host:port、loop://
    port: str = ""
    baud: int = 115200
    bytesize: int = 8
    parity: str = "N"             # N / E / O / M / S
    stopbits: float = 1
    rtscts: bool = False
    xonxoff: bool = False
    dtr: bool = True              # 打开时 DTR/RTS 的电平（有的板子接了复位 / BOOT 脚）
    rts: bool = True
    # RTT：用项目的硬件会话（和测试 agent 共用同一个 J-Link 连接）
    project_id: int = 0
    rtt_channel: int = 0
    # TCP：ser2net、串口服务器，或 J-Link RTT Telnet（JLinkGDBServer / RTT Viewer 开着时端口 19021）
    host: str = "127.0.0.1"
    tcp_port: int = 19021
    # 通用
    encoding: str = "utf-8"       # 只影响后端写的文本日志；页面自己选编码
    record: bool = True
    reconnect: bool = True


class Transport:
    def read(self) -> bytes: ...          # 最多阻塞几十毫秒
    def write(self, data: bytes) -> None: ...
    def close(self) -> None: ...
    def control(self, **kw) -> dict:
        raise TermError("这种连接没有控制线")


class SimTransport(Transport):
    def __init__(self) -> None:
        from .simshell import SimShell

        self.shell = SimShell(source="UART")

    def read(self) -> bytes:
        data = self.shell.poll()
        if not data:
            time.sleep(0.03)
        return data

    def write(self, data: bytes) -> None:
        self.shell.feed(data)

    def close(self) -> None:
        pass

    def control(self, **kw) -> dict:
        if kw.get("brk"):
            self.shell.reboot()   # 模拟：Break 当作复位
        return {"dtr": True, "rts": True}


class SerialTransport(Transport):
    def __init__(self, cfg: TermConfig):
        try:
            import serial
        except ImportError as e:  # pragma: no cover
            raise TermError("没有安装 pyserial") from e
        if not cfg.port:
            raise TermError("没有选串口")
        try:
            s = serial.serial_for_url(cfg.port, do_not_open=True)
            s.baudrate = cfg.baud
            s.bytesize = cfg.bytesize
            s.parity = cfg.parity
            s.stopbits = cfg.stopbits
            s.rtscts = cfg.rtscts
            s.xonxoff = cfg.xonxoff
            s.timeout = 0.03
            s.write_timeout = 2
            s.dtr = cfg.dtr
            s.rts = cfg.rts
            s.open()
        except Exception as e:  # noqa: BLE001
            raise TermError(f"打开 {cfg.port} 失败：{e}") from e
        self.s = s

    def read(self) -> bytes:
        n = self.s.in_waiting
        return self.s.read(n if n else 1)

    def write(self, data: bytes) -> None:
        self.s.write(data)

    def close(self) -> None:
        try:
            self.s.close()
        except Exception:  # noqa: BLE001
            pass

    def control(self, **kw) -> dict:
        if kw.get("dtr") is not None:
            self.s.dtr = bool(kw["dtr"])
        if kw.get("rts") is not None:
            self.s.rts = bool(kw["rts"])
        if kw.get("brk"):
            self.s.send_break(0.25)
        return {"dtr": bool(self.s.dtr), "rts": bool(self.s.rts)}


class TcpTransport(Transport):
    def __init__(self, cfg: TermConfig):
        try:
            self.sock = socket.create_connection((cfg.host, cfg.tcp_port), timeout=3)
        except OSError as e:
            raise TermError(f"连接 {cfg.host}:{cfg.tcp_port} 失败：{e}") from e
        self.sock.settimeout(0.05)

    def read(self) -> bytes:
        try:
            data = self.sock.recv(65536)
        except socket.timeout:
            return b""
        if not data:
            raise TermError("对方关闭了连接")
        return data

    def write(self, data: bytes) -> None:
        self.sock.sendall(data)

    def close(self) -> None:
        try:
            self.sock.close()
        except OSError:
            pass


class RttTransport(Transport):
    def __init__(self, cfg: TermConfig):
        from sqlmodel import Session

        from ..db import engine
        from ..hardware.service import hardware
        from ..models import Project

        with Session(engine) as s:
            p = s.get(Project, cfg.project_id)
            if p is None:
                raise TermError("RTT 需要选择项目（用项目的 J-Link 配置）")
            s.expunge(p)
        self.hw = hardware.get(p)
        self.ch = cfg.rtt_channel
        self.q = bytearray()
        self.qlock = threading.Lock()
        try:
            self.hw.ensure_connected()
        except Exception as e:  # noqa: BLE001
            raise TermError(f"连接硬件失败：{e}") from e
        self.hw.rtt_subscribe(self._on)

    def _on(self, ch: int, data: bytes) -> None:
        if ch == self.ch:
            with self.qlock:
                self.q += data

    def read(self) -> bytes:
        try:
            self.hw.rtt_pull(self.ch)   # 读到的数据经 _on 回到本会话（也分给 agent）
        except Exception as e:  # noqa: BLE001
            raise TermError(f"RTT 读取失败：{e}") from e
        with self.qlock:
            data = bytes(self.q)
            self.q.clear()
        if not data:
            time.sleep(0.02)
        return data

    def write(self, data: bytes) -> None:
        self.hw.rtt_write(self.ch, data)

    def close(self) -> None:
        self.hw.rtt_unsubscribe(self._on)


def _open(cfg: TermConfig) -> Transport:
    if cfg.kind == "sim":
        return SimTransport()
    if cfg.kind == "serial":
        return SerialTransport(cfg)
    if cfg.kind == "tcp":
        return TcpTransport(cfg)
    if cfg.kind == "rtt":
        return RttTransport(cfg)
    raise TermError(f"不支持的连接类型：{cfg.kind}")


def describe(cfg: TermConfig) -> str:
    if cfg.kind == "serial":
        return f"{cfg.port} {cfg.baud} {cfg.bytesize}{cfg.parity}{cfg.stopbits:g}"
    if cfg.kind == "tcp":
        return f"tcp://{cfg.host}:{cfg.tcp_port}"
    if cfg.kind == "rtt":
        return f"J-Link RTT 通道 {cfg.rtt_channel}"
    return "模拟调试串口"


class TermSession:
    def __init__(self, cfg: TermConfig):
        self.id = uuid.uuid4().hex[:8]
        self.cfg = cfg
        self.title = cfg.name or describe(cfg)
        self.lock = threading.Lock()
        self.chunks: deque[tuple[int, float, str, bytes]] = deque()   # (seq, 时间戳, rx/tx/sys, 数据)
        self.buf_bytes = 0
        self.seq = 0
        self.rx_bytes = self.tx_bytes = 0
        self.rate_win: deque[tuple[float, int]] = deque()
        self.state = "connecting"   # connecting / open / reconnecting / closed / error
        self.error = ""
        self.ctl: dict = {"dtr": cfg.dtr, "rts": cfg.rts}
        self.created = time.time()
        self.tx_lock = threading.Lock()
        self._stop = threading.Event()
        self._tr: Transport | None = None
        # 文本日志
        self.log_path: Path | None = None
        self._log = None
        self._log_size = 0
        self._dec = codecs.getincrementaldecoder(self._codec(cfg.encoding))("replace")
        self._pending = ""
        if cfg.record:
            safe = re.sub(r"[^\w.-]+", "_", self.title)[:40].strip("_") or cfg.kind
            self.log_path = LOGS_DIR / f"term_{datetime.now():%Y%m%d-%H%M%S}_{safe}.log"
            self._log = open(self.log_path, "w", encoding="utf-8", newline="\n")
            self._log.write(f"# {self.title}  ({describe(cfg)})  开始于 {datetime.now():%Y-%m-%d %H:%M:%S}\n")
        # 第一次打开失败直接报错给页面（不进后台重连），之后断线才自动重连
        self._tr = _open(cfg)
        self.state = "open"
        self._sys(f"已连接 {describe(cfg)}")
        self._thread = threading.Thread(target=self._loop, name=f"term-{self.id}", daemon=True)
        self._thread.start()

    @staticmethod
    def _codec(name: str) -> str:
        try:
            codecs.lookup(name)
            return name
        except LookupError:
            return "utf-8"

    # ------------------------------------------------------------ 缓冲
    def _push(self, kind: str, data: bytes) -> None:
        t = time.time()
        with self.lock:
            self.seq += 1
            self.chunks.append((self.seq, t, kind, data))
            self.buf_bytes += len(data)
            while self.buf_bytes > MAX_BUFFER and len(self.chunks) > 1:
                self.buf_bytes -= len(self.chunks.popleft()[3])
            if kind == "rx":
                self.rx_bytes += len(data)
                self.rate_win.append((t, len(data)))
            elif kind == "tx":
                self.tx_bytes += len(data)
        self._write_log(kind, data, t)

    def _sys(self, text: str) -> None:
        self._push("sys", text.encode("utf-8"))

    def _write_log(self, kind: str, data: bytes, t: float) -> None:
        if self._log is None:
            return
        stamp = datetime.fromtimestamp(t).strftime("%H:%M:%S.%f")[:-3]
        try:
            if kind == "rx":
                text = self._pending + self._dec.decode(ANSI.sub(b"", data))
                lines = re.split(r"\r\n|\n|\r(?!$)", text)
                self._pending = lines.pop()
                out = "".join(f"[{stamp}] {ln}\n" for ln in lines)
            elif kind == "tx":
                out = f"[{stamp}] >> {data.decode(self._codec(self.cfg.encoding), 'replace').rstrip(chr(13) + chr(10))!r}\n"
            else:
                out = f"[{stamp}] -- {data.decode('utf-8', 'replace')}\n"
            if out:
                self._log.write(out)
                self._log.flush()
                self._log_size += len(out)
                if self._log_size > MAX_LOG:
                    self._log.write("# 日志超过上限，停止记录\n")
                    self._log.close()
                    self._log = None
        except (OSError, ValueError):
            self._log = None

    def chunks_after(self, after: int, max_bytes: int = 512 * 1024) -> dict:
        with self.lock:
            first = self.chunks[0][0] if self.chunks else self.seq + 1
            gap = after + 1 < first and after < self.seq
            out, size = [], 0
            for seq, t, kind, data in self.chunks:
                if seq <= after:
                    continue
                out.append({"seq": seq, "t": t, "dir": kind, "b64": base64.b64encode(data).decode()})
                size += len(data)
                if size >= max_bytes:
                    break
            return {"chunks": out, "seq": self.seq, "gap": gap, "more": bool(out) and out[-1]["seq"] < self.seq}

    # ------------------------------------------------------------ 收发
    def _loop(self) -> None:
        while not self._stop.is_set():
            tr = self._tr
            if tr is None:
                if not self._reconnect():
                    return
                continue
            try:
                data = tr.read()
            except Exception as e:  # noqa: BLE001
                if self._stop.is_set():
                    return
                self._drop(f"连接断开：{e}")
                continue
            if data:
                self._push("rx", data)

    def _drop(self, why: str) -> None:
        tr, self._tr = self._tr, None
        if tr is not None:
            tr.close()
        self.error = why
        self._sys(why)
        self.state = "reconnecting" if self.cfg.reconnect and self.cfg.kind != "sim" else "error"

    def _reconnect(self) -> bool:
        if self.state != "reconnecting":
            return False
        while not self._stop.wait(1.0):
            try:
                self._tr = _open(self.cfg)
            except Exception as e:  # noqa: BLE001
                self.error = str(e)
                continue
            self.state = "open"
            self.error = ""
            self._sys("已重新连接")
            return True
        return False

    def send(self, data: bytes, char_delay_ms: float = 0) -> None:
        tr = self._tr
        if tr is None or self.state != "open":
            raise TermError("连接没有打开" + (f"：{self.error}" if self.error else ""))
        with self.tx_lock:
            try:
                if char_delay_ms > 0:
                    for b in data:
                        tr.write(bytes([b]))
                        time.sleep(char_delay_ms / 1000)
                else:
                    tr.write(data)
            except Exception as e:  # noqa: BLE001
                raise TermError(f"发送失败：{e}") from e
        self._push("tx", data)

    def control(self, **kw) -> dict:
        tr = self._tr
        if tr is None:
            raise TermError("连接没有打开")
        try:
            self.ctl = tr.control(**kw)
        except TermError:
            raise
        except Exception as e:  # noqa: BLE001
            raise TermError(f"控制线操作失败：{e}") from e
        if kw.get("brk"):
            self._sys("发送 Break")
        return self.ctl

    def close(self) -> None:
        self._stop.set()
        tr, self._tr = self._tr, None
        if tr is not None:
            tr.close()
        self._thread.join(timeout=1)
        self.state = "closed"
        if self._log is not None:
            try:
                if self._pending:
                    self._log.write(f"[{datetime.now():%H:%M:%S}] {self._pending}\n")
                self._log.write(f"# 结束于 {datetime.now():%Y-%m-%d %H:%M:%S}\n")
                self._log.close()
            except OSError:
                pass
            self._log = None

    def status(self) -> dict:
        now = time.time()
        with self.lock:
            while self.rate_win and now - self.rate_win[0][0] > 2:
                self.rate_win.popleft()
            rate = sum(n for _, n in self.rate_win) / 2
        return {"id": self.id, "title": self.title, "desc": describe(self.cfg), "kind": self.cfg.kind,
                "state": self.state, "error": self.error, "seq": self.seq, "rx_bytes": self.rx_bytes,
                "tx_bytes": self.tx_bytes, "rx_rate": rate, "ctl": self.ctl, "created": self.created,
                "log": self.log_path.name if self.log_path else "", "cfg": asdict(self.cfg)}


class TermManager:
    def __init__(self) -> None:
        self.sessions: dict[str, TermSession] = {}
        self.lock = threading.Lock()

    def open(self, cfg: TermConfig) -> TermSession:
        with self.lock:
            for s in self.sessions.values():
                if cfg.kind == "serial" and s.cfg.kind == "serial" and s.cfg.port == cfg.port:
                    raise TermError(f"{cfg.port} 已经在会话「{s.title}」里打开了")
                if cfg.kind == "rtt" and s.cfg.kind == "rtt" and (s.cfg.project_id, s.cfg.rtt_channel) == (cfg.project_id, cfg.rtt_channel):
                    raise TermError(f"RTT 通道 {cfg.rtt_channel} 已经在会话「{s.title}」里打开了")
        s = TermSession(cfg)
        with self.lock:
            self.sessions[s.id] = s
        return s

    def get(self, sid: str) -> TermSession:
        s = self.sessions.get(sid)
        if s is None:
            raise TermError("会话不存在（可能后端重启过）")
        return s

    def close(self, sid: str) -> None:
        with self.lock:
            s = self.sessions.pop(sid, None)
        if s is not None:
            s.close()

    def close_all(self) -> None:
        for sid in list(self.sessions):
            self.close(sid)


terms = TermManager()


def list_ports() -> list[dict]:
    try:
        from serial.tools import list_ports as lp
    except ImportError:  # pragma: no cover
        return []
    busy = {s.cfg.port for s in terms.sessions.values() if s.cfg.kind == "serial"}
    out = []
    for p in sorted(lp.comports(), key=lambda p: p.device):
        out.append({"device": p.device, "desc": p.description if p.description != "n/a" else "",
                    "hwid": p.hwid, "vid": p.vid, "pid": p.pid, "manufacturer": p.manufacturer or "",
                    "serial": p.serial_number or "", "busy": p.device in busy})
    return out
