"""第二期：派 agent 实现需求、查看进度、审核（批准/驳回/放弃）、构建记录。"""
from __future__ import annotations

import json
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlmodel import Session, select

from ..db import get_session
from ..models import AgentRun, Build, Project, Requirement, ReqStatus, RunStatus, now
from ..services import gitops
from ..services.builder import build_log_path
from ..services.events import emit, read_events
from ..services.runner import runner
from .requirements import req_out

router = APIRouter(prefix="/api", tags=["runs"])


def run_out(r: AgentRun) -> dict:
    return r.model_dump()


def build_out(b: Build) -> dict:
    d = b.model_dump()
    d["memory"] = json.loads(b.memory) if b.memory else []
    return d


def _req_proj(req_id: int, s: Session) -> tuple[Requirement, Project]:
    req = s.get(Requirement, req_id)
    if not req:
        raise HTTPException(404, "需求不存在")
    proj = s.get(Project, req.project_id)
    if not proj:
        raise HTTPException(404, "项目不存在")
    return req, proj


def _active_run(req_id: int, s: Session) -> AgentRun | None:
    return s.exec(
        select(AgentRun).where(
            AgentRun.requirement_id == req_id, AgentRun.status.in_([RunStatus.queued, RunStatus.running])  # type: ignore[attr-defined]
        )
    ).first()


class ImplementBody(BaseModel):
    feedback: str = ""


def _start_run(req: Requirement, proj: Project, feedback: str, s: Session, kind: str = "implement") -> AgentRun:
    if _active_run(req.id, s):  # type: ignore[arg-type]
        raise HTTPException(409, "这个需求已有 agent 在运行")
    if not proj.local_path or not gitops.is_repo(Path(proj.local_path).expanduser()):
        raise HTTPException(422, "项目本地路径不是 git 仓库，无法派 agent")
    run = AgentRun(requirement_id=req.id, project_id=proj.id, feedback=feedback, kind=kind)  # type: ignore[arg-type]
    s.add(run)
    req.status = ReqStatus.implementing if kind == "implement" else ReqStatus.testing
    req.updated_at = now()
    s.add(req)
    s.commit()
    s.refresh(run)
    label = "上板测试已排队" if kind == "test" else "已排队" + ("（带审核意见重做）" if feedback else "")
    emit(run.id, "status", status="queued", text=label)  # type: ignore[arg-type]
    runner.enqueue(run.id)  # type: ignore[arg-type]
    return run


@router.post("/requirements/{req_id}/implement", status_code=201)
def implement(req_id: int, body: ImplementBody, s: Session = Depends(get_session)):
    """派实现 agent。待处理、失败、待审核（驳回重做）状态都可以发起。"""
    req, proj = _req_proj(req_id, s)
    if req.status not in (ReqStatus.pending, ReqStatus.failed, ReqStatus.review):
        raise HTTPException(409, f"当前状态（{req.status.value}）不能派 agent")
    return run_out(_start_run(req, proj, body.feedback, s))


@router.post("/requirements/{req_id}/reject", status_code=201)
def reject(req_id: int, body: ImplementBody, s: Session = Depends(get_session)):
    """驳回：带上审核意见，让 agent 在原分支上继续改。"""
    req, proj = _req_proj(req_id, s)
    if req.status not in (ReqStatus.review, ReqStatus.failed):
        raise HTTPException(409, "只有待审核或失败的需求可以驳回重做")
    if not body.feedback.strip():
        raise HTTPException(422, "请写明修改意见")
    return run_out(_start_run(req, proj, body.feedback, s))


@router.post("/requirements/{req_id}/approve")
def approve(req_id: int, s: Session = Depends(get_session)):
    """批准代码 → 自动派测试 agent 上板测试。"""
    req, proj = _req_proj(req_id, s)
    if req.status != ReqStatus.review:
        raise HTTPException(409, "只有待审核的需求可以批准")
    _start_run(req, proj, "", s, kind="test")
    s.refresh(req)
    return req_out(req, s)


class VerdictBody(BaseModel):
    passed: bool
    note: str = ""


@router.post("/requirements/{req_id}/verdict")
def manual_verdict(req_id: int, body: VerdictBody, s: Session = Depends(get_session)):
    """人工判定：自己上板/用仪器验证后，直接判通过（→ 待发布）或不通过（→ 失败）。"""
    req, proj = _req_proj(req_id, s)
    if _active_run(req_id, s):
        raise HTTPException(409, "测试还在运行")
    if req.status not in (ReqStatus.testing, ReqStatus.failed):
        raise HTTPException(409, "只有测试中或失败的需求可以人工判定")
    from ..models import TestReport

    last = s.exec(select(TestReport).where(TestReport.requirement_id == req_id).order_by(TestReport.id.desc())).first()  # type: ignore[union-attr]
    verdict = "pass" if body.passed else "fail"
    s.add(TestReport(run_id=last.run_id if last else 0, requirement_id=req_id, project_id=proj.id,  # type: ignore[arg-type]
                     verdict=verdict, summary=f"【人工判定】{body.note or ('人工验证通过' if body.passed else '人工验证不通过')}",
                     items="[]", commit=req.head_commit, hw_backend="manual", firmware=last.firmware if last else ""))
    req.status = ReqStatus.ready if body.passed else ReqStatus.failed
    req.updated_at = now()
    s.add(req)
    s.commit()
    s.refresh(req)
    return req_out(req, s)


@router.post("/requirements/{req_id}/test", status_code=201)
def start_test(req_id: int, s: Session = Depends(get_session)):
    """手动（重新）上板测试。"""
    req, proj = _req_proj(req_id, s)
    if not req.head_commit:
        raise HTTPException(409, "还没有 agent 提交的代码，不能测试")
    if req.status not in (ReqStatus.testing, ReqStatus.failed, ReqStatus.ready):
        raise HTTPException(409, f"当前状态（{req.status.value}）不能测试，先审核通过")
    return run_out(_start_run(req, proj, "", s, kind="test"))


@router.post("/requirements/{req_id}/discard")
def discard(req_id: int, s: Session = Depends(get_session)):
    """放弃 agent 的改动：删除 worktree 和分支，需求回到待处理。"""
    req, proj = _req_proj(req_id, s)
    if _active_run(req_id, s):
        raise HTTPException(409, "agent 还在运行，先取消")
    cleanup_requirement(req, proj)
    req.status = ReqStatus.pending
    req.branch = req.base_commit = req.head_commit = ""
    req.updated_at = now()
    s.add(req)
    s.commit()
    s.refresh(req)
    return req_out(req, s)


def cleanup_requirement(req: Requirement, proj: Project) -> None:
    repo = Path(proj.local_path).expanduser()
    if req.branch and gitops.is_repo(repo):
        gitops.remove_worktree(repo, gitops.worktree_path(proj.id, req.id), req.branch)  # type: ignore[arg-type]


@router.get("/requirements/{req_id}/diff")
def diff(req_id: int, s: Session = Depends(get_session)):
    req, proj = _req_proj(req_id, s)
    if not (req.base_commit and req.head_commit):
        return {"base": req.base_commit, "head": req.head_commit, "files": []}
    repo = Path(proj.local_path).expanduser()
    try:
        files = gitops.diff_files(repo, req.base_commit, req.head_commit)
    except gitops.GitError as e:
        raise HTTPException(500, str(e))
    return {"base": req.base_commit, "head": req.head_commit, "branch": req.branch, "files": files}


@router.get("/requirements/{req_id}/diff/file")
def diff_file(req_id: int, path: str, s: Session = Depends(get_session)):
    req, proj = _req_proj(req_id, s)
    repo = Path(proj.local_path).expanduser()
    old = gitops.file_at(repo, req.base_commit, path) if req.base_commit else None
    new = gitops.file_at(repo, req.head_commit, path) if req.head_commit else None
    return {"path": path, "old": gitops.decode_text(old), "new": gitops.decode_text(new)}


# ------------------------------------------------------------------ runs


@router.get("/runs")
def list_runs(
    requirement_id: Optional[int] = None,
    project_id: Optional[int] = None,
    limit: int = Query(50, le=500),
    s: Session = Depends(get_session),
):
    q = select(AgentRun)
    if requirement_id is not None:
        q = q.where(AgentRun.requirement_id == requirement_id)
    if project_id is not None:
        q = q.where(AgentRun.project_id == project_id)
    return [run_out(r) for r in s.exec(q.order_by(AgentRun.id.desc()).limit(limit)).all()]  # type: ignore[union-attr]


@router.get("/runs/{run_id}")
def get_run(run_id: int, s: Session = Depends(get_session)):
    r = s.get(AgentRun, run_id)
    if not r:
        raise HTTPException(404, "任务不存在")
    return run_out(r)


@router.get("/runs/{run_id}/events")
def run_events(run_id: int, after: int = 0):
    events, cursor = read_events(run_id, after)
    return {"events": events, "cursor": cursor}


@router.post("/runs/{run_id}/cancel")
def cancel_run(run_id: int):
    if not runner.cancel(run_id):
        raise HTTPException(409, "任务不在运行或排队中")
    return {"ok": True}


# ------------------------------------------------------------------ builds


@router.get("/builds")
def list_builds(
    requirement_id: Optional[int] = None,
    project_id: Optional[int] = None,
    limit: int = Query(50, le=500),
    s: Session = Depends(get_session),
):
    q = select(Build)
    if requirement_id is not None:
        q = q.where(Build.requirement_id == requirement_id)
    if project_id is not None:
        q = q.where(Build.project_id == project_id)
    return [build_out(b) for b in s.exec(q.order_by(Build.id.desc()).limit(limit)).all()]  # type: ignore[union-attr]


@router.get("/builds/{build_id}/log")
def build_log(build_id: int, offset: int = 0, s: Session = Depends(get_session)):
    b = s.get(Build, build_id)
    if not b:
        raise HTTPException(404, "构建不存在")
    p = build_log_path(build_id)
    if not p.is_file():
        return {"text": "", "offset": offset, "status": b.status}
    with open(p, "rb") as f:
        f.seek(offset)
        data = f.read(512 * 1024)
    # 按整行返回，避免把多字节字符切成两半
    if len(data) == 512 * 1024 and b"\n" in data:
        data = data[: data.rfind(b"\n") + 1]
    return {"text": data.decode("utf-8", "replace"), "offset": offset + len(data), "status": b.status}
