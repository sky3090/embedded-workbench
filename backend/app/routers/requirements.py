from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from sqlmodel import Session, select

from ..db import get_session
from ..models import (
    Project,
    ReqKind,
    ReqStatus,
    Requirement,
    RequirementCreate,
    RequirementUpdate,
    now,
)

router = APIRouter(prefix="/api/requirements", tags=["requirements"])


def req_out(r: Requirement, session: Session) -> dict:
    p = session.get(Project, r.project_id)
    return {**r.model_dump(), "project_name": p.name if p else "（已删除）"}


@router.get("")
def list_requirements(
    project_id: Optional[int] = None,
    status: Optional[ReqStatus] = None,
    kind: Optional[ReqKind] = None,
    session: Session = Depends(get_session),
):
    q = select(Requirement)
    if project_id is not None:
        q = q.where(Requirement.project_id == project_id)
    if status is not None:
        q = q.where(Requirement.status == status)
    if kind is not None:
        q = q.where(Requirement.kind == kind)
    rows = session.exec(q.order_by(Requirement.priority, Requirement.updated_at.desc())).all()
    return [req_out(r, session) for r in rows]


@router.post("", status_code=201)
def create_requirement(body: RequirementCreate, session: Session = Depends(get_session)):
    if not session.get(Project, body.project_id):
        raise HTTPException(422, "项目不存在")
    if not body.title.strip():
        raise HTTPException(422, "标题不能为空")
    r = Requirement.model_validate(body)
    session.add(r)
    session.commit()
    session.refresh(r)
    return req_out(r, session)


@router.get("/{req_id}")
def get_requirement(req_id: int, session: Session = Depends(get_session)):
    r = session.get(Requirement, req_id)
    if not r:
        raise HTTPException(404, "需求不存在")
    return req_out(r, session)


@router.patch("/{req_id}")
def update_requirement(req_id: int, body: RequirementUpdate, session: Session = Depends(get_session)):
    r = session.get(Requirement, req_id)
    if not r:
        raise HTTPException(404, "需求不存在")
    for k, v in body.model_dump(exclude_unset=True).items():
        setattr(r, k, v)
    r.updated_at = now()
    session.add(r)
    session.commit()
    session.refresh(r)
    return req_out(r, session)


@router.delete("/{req_id}", status_code=204)
def delete_requirement(req_id: int, session: Session = Depends(get_session)):
    from ..services.removal import RemovalBlocked, remove_requirement

    r = session.get(Requirement, req_id)
    if not r:
        raise HTTPException(404, "需求不存在")
    try:
        remove_requirement(session, r)
    except RemovalBlocked as e:
        raise HTTPException(409, str(e))
    session.commit()
