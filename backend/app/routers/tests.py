"""第三期：测试报告、人工确认、硬件状态与手动读变量。"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlmodel import Session, select

from ..db import get_session
from ..hardware.backends import HardwareError
from ..hardware.service import hardware
from ..models import HwConfirm, Project, Requirement, TestReport, now
from ..services import gitops
from ..services.runner import _find_artifact

router = APIRouter(prefix="/api", tags=["tests"])


def report_out(r: TestReport) -> dict:
    d = r.model_dump()
    d["items"] = json.loads(r.items or "[]")
    return d


@router.get("/reports")
def list_reports(requirement_id: Optional[int] = None, limit: int = Query(50, le=500), s: Session = Depends(get_session)):
    q = select(TestReport)
    if requirement_id is not None:
        q = q.where(TestReport.requirement_id == requirement_id)
    return [report_out(r) for r in s.exec(q.order_by(TestReport.id.desc()).limit(limit)).all()]  # type: ignore[union-attr]


@router.get("/reports/{report_id}")
def get_report(report_id: int, s: Session = Depends(get_session)):
    r = s.get(TestReport, report_id)
    if not r:
        raise HTTPException(404, "报告不存在")
    return report_out(r)


# ------------------------------------------------------------------ 人工确认


def confirm_out(c: HwConfirm, s: Session) -> dict:
    req = s.get(Requirement, c.requirement_id)
    return {**c.model_dump(), "title": req.title if req else ""}


@router.get("/confirms")
def list_confirms(status: Optional[str] = "pending", requirement_id: Optional[int] = None, s: Session = Depends(get_session)):
    q = select(HwConfirm)
    if status:
        q = q.where(HwConfirm.status == status)
    if requirement_id is not None:
        q = q.where(HwConfirm.requirement_id == requirement_id)
    return [confirm_out(c, s) for c in s.exec(q.order_by(HwConfirm.id.desc()).limit(100)).all()]  # type: ignore[union-attr]


class DecideBody(BaseModel):
    approve: bool
    note: str = ""


@router.post("/confirms/{cid}/decide")
def decide(cid: int, body: DecideBody, s: Session = Depends(get_session)):
    c = s.get(HwConfirm, cid)
    if not c:
        raise HTTPException(404, "确认单不存在")
    if c.status != "pending":
        raise HTTPException(409, f"已处理（{c.status}）")
    c.status = "approved" if body.approve else "rejected"
    c.note = body.note
    c.decided_at = now()
    s.add(c)
    s.commit()
    s.refresh(c)
    return confirm_out(c, s)


# ------------------------------------------------------------------ 硬件


def _session(pid: int, s: Session):
    p = s.get(Project, pid)
    if not p:
        raise HTTPException(404, "项目不存在")
    return p, hardware.get(p)


@router.get("/projects/{pid}/hw")
def hw_status(pid: int, s: Session = Depends(get_session)):
    _, hw = _session(pid, s)
    return hw.status()


@router.post("/projects/{pid}/hw/connect")
def hw_connect(pid: int, s: Session = Depends(get_session)):
    _, hw = _session(pid, s)
    try:
        hw.ensure_connected()
    except HardwareError as e:
        raise HTTPException(502, str(e))
    return hw.status()


@router.post("/projects/{pid}/hw/disconnect")
def hw_disconnect(pid: int, s: Session = Depends(get_session)):
    _, hw = _session(pid, s)
    if hw.owner:
        raise HTTPException(409, f"硬件正被占用：{hw.owner}")
    hw.disconnect()
    return hw.status()


class ReadBody(BaseModel):
    names: list[str]


def _ensure_syms(p: Project, hw) -> None:
    """手动读变量时还没加载 ELF：用项目仓库自己的构建产物。"""
    if hw.syms is not None:
        return
    elf, _ = _find_artifact(Path(p.local_path).expanduser(), p.artifact_path)
    if elf is None:
        raise HTTPException(422, "还没有加载 ELF：先跑一次上板测试，或在项目设置里填好固件产物路径并在仓库里构建")
    hw.load_elf(elf)


@router.post("/projects/{pid}/hw/read")
def hw_read(pid: int, body: ReadBody, s: Session = Depends(get_session)):
    p, hw = _session(pid, s)
    _ensure_syms(p, hw)
    try:
        return hw.read_vars(body.names)
    except HardwareError as e:
        raise HTTPException(502, str(e))


@router.get("/projects/{pid}/hw/symbols")
def hw_symbols(pid: int, q: str = "*", s: Session = Depends(get_session)):
    p, hw = _session(pid, s)
    _ensure_syms(p, hw)
    return hw.syms.search(q, limit=100)  # type: ignore[union-attr]
