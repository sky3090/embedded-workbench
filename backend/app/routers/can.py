"""CAN 分析接口。"""
from __future__ import annotations

from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import FileResponse
from pydantic import BaseModel
from sqlmodel import Session

from ..can.decode import POWER_OBJECTS, risky_frame
from ..can.session import LOGS_DIR, CanError, Config, session
from ..db import get_session
from ..models import Project

router = APIRouter(prefix="/api/can", tags=["can"])


def _err(e: Exception):
    raise HTTPException(422 if isinstance(e, CanError) else 500, str(e))


@router.get("/status")
def status():
    return session.status()


class OpenBody(BaseModel):
    interface: str = "sim"
    channel: str = ""
    bitrate: int = 1_000_000
    fd: bool = False
    data_bitrate: int = 5_000_000
    eds_path: str = ""
    sim_node_id: int = 1
    zlg_device_type: int = 41
    zlg_device_index: int = 0
    zlg_channel: int = 0
    zlg_libpath: str = "library/"
    zlg_resistance: bool = True
    extra: dict = {}


@router.post("/open")
def open_bus(body: OpenBody):
    try:
        session.open(Config(**body.model_dump()))
    except CanError as e:
        _err(e)
    return session.status()


@router.post("/close")
def close_bus():
    session.close()
    return session.status()


@router.get("/frames")
def frames(after: int = 0, limit: int = Query(2000, le=10000)):
    return {"frames": session.frames_after(after, limit), "seq": session.seq}


@router.get("/ids")
def ids():
    return session.id_table()


@router.get("/eds")
def find_eds(project_id: int, s: Session = Depends(get_session)):
    """在项目仓库里找 EDS / DCF 文件，给界面选。"""
    p = s.get(Project, project_id)
    if not p or not p.local_path:
        return []
    root = Path(p.local_path).expanduser()
    out = []
    for ext in ("*.eds", "*.EDS", "*.dcf", "*.DCF"):
        for f in root.rglob(ext):
            if any(part in (".git", "build", "node_modules") for part in f.parts):
                continue
            out.append({"path": str(f), "rel": f.relative_to(root).as_posix(), "size": f.stat().st_size})
    return sorted(out, key=lambda x: (len(x["rel"]), x["rel"]))[:50]


@router.get("/od")
def od():
    return session.od_entries()


class SendBody(BaseModel):
    id: int
    data: str = ""
    ext: bool = False
    fd: bool = False
    brs: bool = False
    period_ms: Optional[float] = None
    confirm: bool = False


def _msg(b: SendBody):
    try:
        data = bytes.fromhex(b.data.replace(" ", "")) if b.data.strip() else b""
    except ValueError:
        raise HTTPException(422, "数据不是合法的十六进制")
    risk = "" if b.ext else risky_frame(b.id, data, session.od)
    if risk and not b.confirm:
        raise HTTPException(409, f"需要确认：{risk}")
    try:
        return session.make_msg(b.id, data, b.ext, b.fd, b.brs)
    except CanError as e:
        _err(e)


@router.post("/send")
def send(body: SendBody):
    msg = _msg(body)
    try:
        if body.period_ms:
            return {"periodic_id": session.start_periodic(msg, body.period_ms)}
        session.send(msg)
    except CanError as e:
        _err(e)
    return {"ok": True}


@router.delete("/periodic/{pid}")
def stop_periodic(pid: str):
    session.stop_periodic(pid)
    return {"ok": True}


class NmtBody(BaseModel):
    node_id: int
    cmd: int
    confirm: bool = False


@router.post("/nmt")
def nmt(body: NmtBody):
    if body.cmd in (0x01, 0x81) and not body.confirm:
        raise HTTPException(409, "需要确认：启动 / 复位节点后 PDO 会生效，电机可能动作")
    try:
        session.nmt(body.node_id, body.cmd)
    except CanError as e:
        _err(e)
    return {"ok": True}


class SdoBody(BaseModel):
    node_id: int
    index: int
    sub: int = 0
    value: Optional[str] = None  # None 为读
    confirm: bool = False


@router.post("/sdo")
def sdo(body: SdoBody):
    try:
        if body.value is None:
            return session.sdo_read(body.node_id, body.index, body.sub)
        if body.index in POWER_OBJECTS and not body.confirm:
            raise HTTPException(409, f"需要确认：写 0x{body.index:04X} {POWER_OBJECTS[body.index]} 可能让电机动作")
        return session.sdo_write(body.node_id, body.index, body.sub, body.value)
    except CanError as e:
        _err(e)


class RecordBody(BaseModel):
    fmt: str = "asc"


@router.post("/record/start")
def record_start(body: RecordBody):
    try:
        return {"file": session.start_record(body.fmt)}
    except CanError as e:
        _err(e)


@router.post("/record/stop")
def record_stop():
    return {"file": session.stop_record()}


@router.get("/logs")
def logs():
    return [{"name": f.name, "size": f.stat().st_size, "mtime": f.stat().st_mtime}
            for f in sorted(LOGS_DIR.glob("can_*.*"), key=lambda p: p.stat().st_mtime, reverse=True)]


@router.get("/logs/{name}")
def download_log(name: str):
    f = (LOGS_DIR / name).resolve()
    if f.parent != LOGS_DIR.resolve() or not f.is_file():
        raise HTTPException(404, "文件不存在")
    return FileResponse(f, filename=name)


class FaultBody(BaseModel):
    code: int = 0x2310


@router.post("/sim/fault")
def sim_fault(body: FaultBody):
    try:
        session.sim_fault(body.code)
    except CanError as e:
        _err(e)
    return {"ok": True}
