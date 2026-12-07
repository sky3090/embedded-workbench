"""远程终端接口。"""
from __future__ import annotations

import base64
import re

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlmodel import Session

from ..db import get_session
from ..hardware.service import hardware
from ..models import Project
from ..terminal.session import LOGS_DIR, TermConfig, TermError, list_ports, terms

router = APIRouter(prefix="/api/term", tags=["term"])


def _run(fn, *a, **kw):
    try:
        return fn(*a, **kw)
    except TermError as e:
        raise HTTPException(422, str(e))


@router.get("/ports")
def ports():
    return list_ports()


@router.get("/rtt-channels")
def rtt_channels(project_id: int, s: Session = Depends(get_session)):
    p = s.get(Project, project_id)
    if p is None:
        raise HTTPException(404, "项目不存在")
    try:
        return hardware.get(p).rtt_channels()
    except Exception as e:  # noqa: BLE001
        raise HTTPException(422, f"读取 RTT 通道失败：{e}")


@router.get("/sessions")
def sessions():
    return [s.status() for s in terms.sessions.values()]


class OpenBody(BaseModel):
    kind: str = "sim"
    name: str = ""
    port: str = ""
    baud: int = 115200
    bytesize: int = 8
    parity: str = "N"
    stopbits: float = 1
    rtscts: bool = False
    xonxoff: bool = False
    dtr: bool = True
    rts: bool = True
    project_id: int = 0
    rtt_channel: int = 0
    host: str = "127.0.0.1"
    tcp_port: int = 19021
    encoding: str = "utf-8"
    record: bool = True
    reconnect: bool = True


@router.post("/sessions", status_code=201)
def open_session(body: OpenBody):
    if body.parity not in ("N", "E", "O", "M", "S") or body.bytesize not in (5, 6, 7, 8) or body.stopbits not in (1, 1.5, 2):
        raise HTTPException(422, "串口参数不合法")
    return _run(terms.open, TermConfig(**body.model_dump())).status()


@router.get("/sessions/{sid}")
def status(sid: str):
    return _run(terms.get, sid).status()


@router.delete("/sessions/{sid}")
def close_session(sid: str):
    terms.close(sid)
    return {"ok": True}


@router.get("/sessions/{sid}/data")
def data(sid: str, after: int = 0, max_kb: int = Query(512, ge=16, le=4096)):
    s = _run(terms.get, sid)
    out = s.chunks_after(after, max_kb * 1024)
    out["state"] = s.state
    out["error"] = s.error
    return out


_ESC = re.compile(r"\\(x[0-9a-fA-F]{2}|r|n|t|e|0|\\)")


def unescape(text: str) -> str:
    """快捷命令里的转义：\\r \\n \\t \\e(ESC) \\0 \\xNN \\\\。"""
    m = {"r": "\r", "n": "\n", "t": "\t", "e": "\x1b", "0": "\x00", "\\": "\\"}
    return _ESC.sub(lambda g: chr(int(g.group(1)[1:], 16)) if g.group(1)[0] == "x" else m[g.group(1)], text)


class SendBody(BaseModel):
    text: str = ""
    hex: bool = False
    b64: str = ""                 # 按键直通模式：原始字节
    eol: str = ""                 # 追加的行尾：""、"\n"、"\r"、"\r\n"
    escapes: bool = False         # 解析 \r \n \xNN 等转义
    encoding: str = "utf-8"
    char_delay_ms: float = 0


@router.post("/sessions/{sid}/send")
def send(sid: str, body: SendBody):
    s = _run(terms.get, sid)
    if body.b64:
        data = base64.b64decode(body.b64)
    elif body.hex:
        try:
            data = bytes.fromhex(re.sub(r"0x|[\s,]", "", body.text, flags=re.I))
        except ValueError:
            raise HTTPException(422, "不是合法的十六进制")
    else:
        text = unescape(body.text) if body.escapes else body.text
        try:
            data = (text + body.eol).encode(body.encoding, "strict")
        except (LookupError, UnicodeEncodeError) as e:
            raise HTTPException(422, f"按 {body.encoding} 编码失败：{e}")
    if body.hex and body.eol:
        data += body.eol.encode()
    if not data:
        return {"ok": True, "bytes": 0}
    if len(data) > 64 * 1024:
        raise HTTPException(422, "一次最多发送 64 KB")
    _run(s.send, data, max(0.0, min(body.char_delay_ms, 200)))
    return {"ok": True, "bytes": len(data)}


class ControlBody(BaseModel):
    dtr: bool | None = None
    rts: bool | None = None
    brk: bool = False


@router.post("/sessions/{sid}/control")
def control(sid: str, body: ControlBody):
    s = _run(terms.get, sid)
    return _run(s.control, dtr=body.dtr, rts=body.rts, brk=body.brk)


@router.get("/logs")
def logs():
    active = {s.log_path.name for s in terms.sessions.values() if s.log_path}
    return [{"name": f.name, "size": f.stat().st_size, "mtime": f.stat().st_mtime, "active": f.name in active}
            for f in sorted(LOGS_DIR.glob("term_*.log"), key=lambda p: p.stat().st_mtime, reverse=True)[:200]]


@router.get("/logs/{name}")
def download_log(name: str):
    f = (LOGS_DIR / name).resolve()
    if f.parent != LOGS_DIR.resolve() or not f.is_file():
        raise HTTPException(404, "文件不存在")
    return FileResponse(f, filename=name, media_type="text/plain; charset=utf-8")


@router.delete("/logs/{name}")
def delete_log(name: str):
    f = (LOGS_DIR / name).resolve()
    if f.parent != LOGS_DIR.resolve() or not f.is_file():
        raise HTTPException(404, "文件不存在")
    if any(s.log_path and s.log_path.name == name for s in terms.sessions.values()):
        raise HTTPException(409, "会话还在记录这个文件，先关闭会话")
    f.unlink()
    return {"ok": True}
