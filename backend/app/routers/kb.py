"""知识库：学习进度与笔记。"""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlmodel import Session, select

from ..db import get_session
from ..models import KbEntry, now

router = APIRouter(prefix="/api/kb", tags=["kb"])
STATUSES = {"todo", "learning", "done"}


@router.get("")
def list_entries(s: Session = Depends(get_session)):
    return {e.key: e.model_dump() for e in s.exec(select(KbEntry)).all()}


class EntryBody(BaseModel):
    status: Optional[str] = None
    notes: Optional[str] = None
    links: Optional[str] = None


@router.put("/{key}")
def save_entry(key: str, body: EntryBody, s: Session = Depends(get_session)):
    if not key or len(key) > 64:
        raise HTTPException(422, "key 不合法")
    if body.status is not None and body.status not in STATUSES:
        raise HTTPException(422, f"status 只能是 {sorted(STATUSES)}")
    e = s.get(KbEntry, key) or KbEntry(key=key)
    if body.status is not None:
        e.status = body.status
    if body.notes is not None:
        e.notes = body.notes
    if body.links is not None:
        e.links = body.links
    e.updated_at = now()
    s.add(e)
    s.commit()
    s.refresh(e)
    return e.model_dump()
