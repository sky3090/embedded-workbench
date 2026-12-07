"""环境页：检测这台电脑的工具和配置，在网页上指定路径 / 填 AI 中转。"""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlmodel import Session, select

from .. import config
from ..db import get_session
from ..models import Project
from ..services import envcheck

router = APIRouter(prefix="/api/env", tags=["env"])


@router.get("")
def report(s: Session = Depends(get_session)):
    return envcheck.full_report(list(s.exec(select(Project)).all()))


class ToolBody(BaseModel):
    path: str = ""          # 空 = 取消指定，回到自动查找


@router.put("/tools/{key}")
def set_tool(key: str, body: ToolBody, s: Session = Depends(get_session)):
    if key not in envcheck.TOOLS:
        raise HTTPException(404, "没有这个工具")
    st = config.load_settings()
    tools = st.setdefault("tools", {})
    if body.path.strip():
        try:
            path, _ = envcheck.validate_tool(key, body.path)
        except ValueError as e:
            raise HTTPException(422, str(e))
        tools[key] = path
    else:
        tools.pop(key, None)
    config.save_settings(st)
    paths = [p.local_path for p in s.exec(select(Project)).all() if p.local_path]
    return envcheck.check_tool(key, paths)


class AiBody(BaseModel):
    base_url: str | None = None
    api_key: str | None = None      # None = 不改；"" = 清除（回到 workbench.env 的值）
    model: str | None = None


@router.put("/ai")
def set_ai(body: AiBody):
    st = config.load_settings()
    ai = st.setdefault("ai", {})
    for k in ("base_url", "api_key", "model"):
        v = getattr(body, k)
        if v is None:
            continue
        v = v.strip()
        if k == "base_url" and v and not v.startswith(("http://", "https://")):
            raise HTTPException(422, "中转地址要以 http:// 或 https:// 开头")
        if v:
            ai[k] = v.rstrip("/") if k == "base_url" else v
        else:
            ai.pop(k, None)
    config.save_settings(st)
    return envcheck.ai_status()


@router.post("/test/ai")
def test_ai():
    return envcheck.test_ai()


@router.post("/test/jlink")
def test_jlink():
    return envcheck.jlink_probes()


@router.post("/test/remote/{pid}")
def test_remote(pid: int, s: Session = Depends(get_session)):
    p = s.get(Project, pid)
    if p is None:
        raise HTTPException(404, "项目不存在")
    return envcheck.test_remote(p)


@router.post("/scan")
def scan_start():
    envcheck.scanner.start()
    return envcheck.scanner.status()


@router.get("/scan")
def scan_status():
    return envcheck.scanner.status()
