"""数据回放接口。"""
from __future__ import annotations

import re
import time
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile
from pydantic import BaseModel
from sqlmodel import Session, select

from ..can import replay as rp
from ..can.session import LOGS_DIR
from ..db import get_session
from ..models import Project

router = APIRouter(prefix="/api/replay", tags=["replay"])
UPLOADS = LOGS_DIR / "uploads"
UPLOADS.mkdir(parents=True, exist_ok=True)


def _allowed(path: Path, s: Session) -> bool:
    """只允许打开工作台的日志目录和各项目仓库里的文件。"""
    p = path.expanduser().resolve()
    roots = [LOGS_DIR.resolve()] + [Path(x.local_path).expanduser().resolve() for x in s.exec(select(Project)).all() if x.local_path]
    return any(p == r or r in p.parents for r in roots)


@router.get("/files")
def files(project_id: Optional[int] = None, s: Session = Depends(get_session)):
    out = []
    for f in sorted(LOGS_DIR.rglob("*"), key=lambda x: x.stat().st_mtime if x.is_file() else 0, reverse=True):
        if f.is_file() and f.suffix.lower() in rp.SUPPORTED:
            out.append({"path": str(f), "name": f.name, "source": "上传" if f.parent == UPLOADS else "录制", "size": f.stat().st_size, "mtime": f.stat().st_mtime})
    if project_id is not None:
        p = s.get(Project, project_id)
        if p and p.local_path and Path(p.local_path).expanduser().is_dir():
            root = Path(p.local_path).expanduser()
            for ext in (x for x in rp.SUPPORTED if x != ".csv"):  # 项目里的 .csv 多半是表格，不是 CAN 日志
                for f in root.rglob(f"*{ext}"):
                    if any(x in (".git", "build", "node_modules") for x in f.parts) or not f.is_file():
                        continue
                    out.append({"path": str(f), "name": f.relative_to(root).as_posix(), "source": p.name, "size": f.stat().st_size, "mtime": f.stat().st_mtime})
    return out[:200]


@router.post("/upload", status_code=201)
async def upload(file: UploadFile = File(...)):
    name = re.sub(r"[^\w.\-]+", "_", Path(file.filename or "log").name)
    if Path(name).suffix.lower() not in rp.SUPPORTED:
        raise HTTPException(422, f"不支持的格式（支持 {' '.join(rp.SUPPORTED)}）")
    dest = UPLOADS / f"{time.strftime('%Y%m%d_%H%M%S')}_{name}"
    size = 0
    with open(dest, "wb") as out:
        while chunk := await file.read(1 << 20):
            size += len(chunk)
            if size > 512 * 1024 * 1024:
                out.close()
                dest.unlink(missing_ok=True)
                raise HTTPException(413, "文件超过 512 MB")
            out.write(chunk)
    return {"path": str(dest), "name": dest.name, "size": size}


class LoadBody(BaseModel):
    path: str
    eds_path: str = ""
    bitrate: int = 1_000_000
    data_bitrate: int = 5_000_000


@router.post("/load")
def load(body: LoadBody, s: Session = Depends(get_session)):
    if not _allowed(Path(body.path), s):
        raise HTTPException(403, "只能打开工作台日志目录或项目仓库里的文件")
    if body.eds_path and not _allowed(Path(body.eds_path), s):
        raise HTTPException(403, "EDS 只能来自项目仓库")
    try:
        lf = rp.load(Path(body.path), body.eds_path)
        return rp.summary(lf, body.bitrate, body.data_bitrate)
    except rp.ReplayError as e:
        raise HTTPException(422, str(e))


def _lf(fid: str):
    try:
        return rp.get(fid)
    except rp.ReplayError as e:
        raise HTTPException(404, str(e))


def _ids(ids: str) -> set[int] | None:
    if not ids.strip():
        return None
    try:
        return {int(x, 16) for x in re.split(r"[,\s]+", ids.strip()) if x}
    except ValueError:
        raise HTTPException(422, "ID 列表格式：181,581（十六进制）")


@router.get("/{fid}/frames")
def frames(fid: str, t: float = 0, before: int = Query(50, le=1000), after: int = Query(150, le=2000), ids: str = ""):
    return rp.frames(_lf(fid), t, before, after, _ids(ids))


@router.get("/{fid}/signals")
def signals(fid: str):
    return rp.signal_list(_lf(fid))


@router.get("/{fid}/series")
def series(fid: str, key: str, max_points: int = Query(2000, le=20000)):
    try:
        return rp.series(_lf(fid), key, max_points)
    except rp.ReplayError as e:
        raise HTTPException(404, str(e))


class PlayBody(BaseModel):
    speed: float = 1.0
    t0: float = 0
    t1: float = 1e12
    ids: str = ""
    include_tx: bool = False
    loop: bool = False
    confirm: bool = False


@router.post("/{fid}/play")
def play(fid: str, body: PlayBody):
    lf = _lf(fid)
    sel_ids = _ids(body.ids)
    idxs = [i for i in range(lf.n) if body.t0 <= lf.t[i] <= body.t1 and (sel_ids is None or lf.ids[i] in sel_ids) and (body.include_tx or lf.rx[i])]
    risky = rp.risky_in(lf, idxs)
    if risky and not body.confirm:
        raise HTTPException(409, "需要确认：回放内容里有会让电机动作的报文 —— " + "；".join(risky[:5]))
    try:
        rp.player.start(lf, body.speed, body.t0, body.t1, sel_ids, body.include_tx, body.loop)
    except rp.ReplayError as e:
        raise HTTPException(422, str(e))
    return rp.player.state


@router.get("/play/status")
def play_status():
    return rp.player.state


@router.post("/play/stop")
def play_stop():
    rp.player.stop()
    return rp.player.state


class PauseBody(BaseModel):
    paused: bool


@router.post("/play/pause")
def play_pause(body: PauseBody):
    rp.player.pause(body.paused)
    return rp.player.state
