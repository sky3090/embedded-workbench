from __future__ import annotations

from pathlib import Path

from fastapi import APIRouter, Depends, HTTPException
from sqlmodel import Session, func, select

from ..db import get_session
from ..models import Project, ProjectCreate, ProjectUpdate, Requirement, ReqStatus, now

router = APIRouter(prefix="/api/projects", tags=["projects"])


def project_out(p: Project, session: Session) -> dict:
    """附带需求统计和完成度。完成度 = 已发布 / (总数 - 已关闭)。"""
    rows = session.exec(
        select(Requirement.status, func.count()).where(Requirement.project_id == p.id).group_by(Requirement.status)
    ).all()
    counts = {s.value: 0 for s in ReqStatus}
    for status, n in rows:
        counts[status.value if isinstance(status, ReqStatus) else status] = n
    effective = sum(counts.values()) - counts["closed"]
    progress = round(counts["released"] / effective * 100) if effective else 0
    path_ok = bool(p.local_path) and Path(p.local_path).expanduser().is_dir()
    return {**p.model_dump(), "req_counts": counts, "progress": progress, "path_ok": path_ok}


def get_project_or_404(project_id: int, session: Session) -> Project:
    p = session.get(Project, project_id)
    if not p:
        raise HTTPException(404, "项目不存在")
    return p


@router.get("")
def list_projects(session: Session = Depends(get_session)):
    projects = session.exec(select(Project).order_by(Project.focus.desc(), Project.updated_at.desc())).all()
    return [project_out(p, session) for p in projects]


@router.post("", status_code=201)
def create_project(body: ProjectCreate, session: Session = Depends(get_session)):
    if not body.name.strip():
        raise HTTPException(422, "项目名不能为空")
    p = Project.model_validate(body)
    if p.focus:
        _clear_focus(session)
    session.add(p)
    session.commit()
    session.refresh(p)
    return project_out(p, session)


@router.get("/{project_id}")
def get_project(project_id: int, session: Session = Depends(get_session)):
    return project_out(get_project_or_404(project_id, session), session)


@router.patch("/{project_id}")
def update_project(project_id: int, body: ProjectUpdate, session: Session = Depends(get_session)):
    p = get_project_or_404(project_id, session)
    data = body.model_dump(exclude_unset=True)
    if data.get("focus"):
        _clear_focus(session)
    for k, v in data.items():
        setattr(p, k, v)
    p.updated_at = now()
    session.add(p)
    session.commit()
    session.refresh(p)
    return project_out(p, session)


@router.delete("/{project_id}", status_code=204)
def delete_project(project_id: int, session: Session = Depends(get_session)):
    from ..services.removal import RemovalBlocked, remove_project

    p = get_project_or_404(project_id, session)
    try:
        remove_project(session, p)
    except RemovalBlocked as e:
        raise HTTPException(409, str(e))
    session.commit()


def _clear_focus(session: Session) -> None:
    """“当前重点”只保留一个。"""
    for other in session.exec(select(Project).where(Project.focus == True)).all():  # noqa: E712
        other.focus = False
        session.add(other)
