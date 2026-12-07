"""AI 助手接口。"""
from __future__ import annotations

from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlmodel import Session, select

from ..db import get_session
from ..models import ChatSession, Project, now
from ..services.assistant import chat_key, chats
from ..services.events import emit, read_events, run_log_path

router = APIRouter(prefix="/api/chats", tags=["chats"])


def out(c: ChatSession) -> dict:
    d = c.model_dump()
    d["running"] = chats.is_running(c.id)  # type: ignore[arg-type]
    return d


@router.get("")
def list_chats(project_id: Optional[int] = None, s: Session = Depends(get_session)):
    q = select(ChatSession)
    if project_id is not None:
        q = q.where(ChatSession.project_id == project_id)
    return [out(c) for c in s.exec(q.order_by(ChatSession.updated_at.desc()).limit(200)).all()]  # type: ignore[union-attr]


class CreateBody(BaseModel):
    project_id: Optional[int] = None


@router.post("", status_code=201)
def create_chat(body: CreateBody, s: Session = Depends(get_session)):
    if body.project_id is not None and not s.get(Project, body.project_id):
        raise HTTPException(422, "项目不存在")
    c = ChatSession(project_id=body.project_id)
    s.add(c)
    s.commit()
    s.refresh(c)
    return out(c)


@router.get("/{cid}")
def get_chat(cid: int, s: Session = Depends(get_session)):
    c = s.get(ChatSession, cid)
    if not c:
        raise HTTPException(404, "对话不存在")
    return out(c)


@router.delete("/{cid}", status_code=204)
def delete_chat(cid: int, s: Session = Depends(get_session)):
    c = s.get(ChatSession, cid)
    if not c:
        raise HTTPException(404, "对话不存在")
    chats.cancel(cid)
    s.delete(c)
    s.commit()
    run_log_path(chat_key(cid)).unlink(missing_ok=True)


class MsgBody(BaseModel):
    text: str


@router.post("/{cid}/messages", status_code=202)
def send(cid: int, body: MsgBody, s: Session = Depends(get_session)):
    c = s.get(ChatSession, cid)
    if not c:
        raise HTTPException(404, "对话不存在")
    if not body.text.strip():
        raise HTTPException(422, "消息为空")
    if chats.is_running(cid):
        raise HTTPException(409, "上一条还在回答")
    emit(chat_key(cid), "user", text=body.text.strip())
    c.updated_at = now()
    s.add(c)
    s.commit()
    chats.start(cid, body.text.strip())
    return {"ok": True}


@router.get("/{cid}/events")
def events(cid: int, after: int = 0):
    ev, cursor = read_events(chat_key(cid), after)
    return {"events": ev, "cursor": cursor, "running": chats.is_running(cid)}


@router.post("/{cid}/cancel")
def cancel(cid: int):
    return {"ok": chats.cancel(cid)}


class DraftDone(BaseModel):
    seq: int
    requirement_id: int


@router.post("/{cid}/draft-created")
def draft_created(cid: int, body: DraftDone):
    """记录某条草稿已创建成需求，刷新后卡片显示“已创建 #id”。"""
    emit(chat_key(cid), "draft_created", draft_seq=body.seq, requirement_id=body.requirement_id)
    return {"ok": True}
