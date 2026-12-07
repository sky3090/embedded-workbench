"""第四期：发布。"""
from __future__ import annotations

import json
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from pydantic import BaseModel
from sqlmodel import Session, select

from ..db import get_session
from ..models import Project, Release, Requirement, ReqStatus
from ..services import release as rel_svc
from ..services.events import read_events
from ..services.runner import runner

router = APIRouter(prefix="/api", tags=["releases"])


def _proj(pid: int, s: Session) -> Project:
    p = s.get(Project, pid)
    if not p:
        raise HTTPException(404, "项目不存在")
    return p


def release_out(r: Release, s: Session) -> dict:
    ids = json.loads(r.requirement_ids or "[]")
    reqs = []
    for i in ids:
        q = s.get(Requirement, i)
        reqs.append({"id": i, "title": q.title if q else "（已删除）", "kind": q.kind.value if q else ""})
    return {**r.model_dump(), "requirements": reqs, "version_changes": json.loads(r.version_changes or "{}"),
            "requirement_ids": ids}


class DraftBody(BaseModel):
    requirement_ids: list[int]


@router.post("/projects/{pid}/releases/draft")
def draft(pid: int, body: DraftBody, s: Session = Depends(get_session)):
    p = _proj(pid, s)
    if not body.requirement_ids:
        raise HTTPException(422, "至少选一个需求")
    try:
        return rel_svc.draft(s, p, body.requirement_ids)
    except (ValueError, rel_svc.gitops.GitError) as e:
        raise HTTPException(422, str(e))


class NotesBody(BaseModel):
    notes: str
    requirement_ids: list[int]


@router.post("/projects/{pid}/releases/ai-notes")
def ai_notes(pid: int, body: NotesBody, s: Session = Depends(get_session)):
    _proj(pid, s)
    ctx = []
    for i in body.requirement_ids:
        r = s.get(Requirement, i)
        if r:
            ctx.append(f"#{r.id} [{r.kind.value}] {r.title}\n描述：{r.description}\n验收：{r.acceptance}")
    try:
        text = runner.run_coro(rel_svc.ai_polish(body.notes, "\n\n".join(ctx)), timeout=300)
    except Exception as e:  # noqa: BLE001
        raise HTTPException(502, f"润色失败：{e}")
    return {"notes": text}


class CreateBody(BaseModel):
    requirement_ids: list[int]
    tag: str
    title: str = ""
    notes: str = ""
    version_changes: dict[str, int] = {}


@router.post("/projects/{pid}/releases", status_code=201)
def create_release(pid: int, body: CreateBody, s: Session = Depends(get_session)):
    p = _proj(pid, s)
    tag = body.tag.strip()
    if not rel_svc.TAG_RE.match(tag):
        raise HTTPException(422, f"tag 不合法：{tag}")
    active = s.exec(select(Release).where(Release.project_id == pid, Release.status.in_(["queued", "running"]))).first()  # type: ignore[attr-defined]
    if active:
        raise HTTPException(409, f"已有发布在进行：{active.tag}")
    if not body.requirement_ids:
        raise HTTPException(422, "至少选一个需求")
    for i in body.requirement_ids:
        r = s.get(Requirement, i)
        if not r or r.project_id != pid or r.status != ReqStatus.ready:
            raise HTTPException(409, f"#{i} 不是这个项目的待发布需求")
    if rel_svc.gitops.git(rel_svc.Path(p.local_path).expanduser(), "tag", "--list", tag, check=False).strip():
        raise HTTPException(409, f"tag {tag} 已存在")
    rel = Release(project_id=pid, tag=tag, title=body.title.strip() or tag, notes=body.notes,
                  requirement_ids=json.dumps(body.requirement_ids), version_changes=json.dumps(body.version_changes))
    s.add(rel)
    s.commit()
    s.refresh(rel)
    runner.enqueue_release(rel.id)  # type: ignore[arg-type]
    return release_out(rel, s)


@router.get("/releases")
def list_releases(project_id: Optional[int] = None, limit: int = Query(50, le=500), s: Session = Depends(get_session)):
    q = select(Release)
    if project_id is not None:
        q = q.where(Release.project_id == project_id)
    return [release_out(r, s) for r in s.exec(q.order_by(Release.id.desc()).limit(limit)).all()]  # type: ignore[union-attr]


@router.get("/releases/{rid}")
def get_release(rid: int, s: Session = Depends(get_session)):
    r = s.get(Release, rid)
    if not r:
        raise HTTPException(404, "发布不存在")
    return release_out(r, s)


@router.get("/releases/{rid}/events")
def release_events(rid: int, after: int = 0):
    events, cursor = read_events(rel_svc.release_events_key(rid), after)
    return {"events": events, "cursor": cursor}


@router.post("/releases/{rid}/cancel")
def cancel_release(rid: int, s: Session = Depends(get_session)):
    r = s.get(Release, rid)
    if not r or r.status not in ("queued", "running"):
        raise HTTPException(409, "发布不在进行中")
    if r.status == "queued":
        r.status, r.error = "failed", "已取消（未开始）"
        s.add(r)
        s.commit()
        return {"ok": True}
    runner.cancel_release(rid)
    return {"ok": True}
