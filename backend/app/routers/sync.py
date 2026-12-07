"""数据同步（VPS）：配置、立即同步、冲突处理。令牌只存在本机 data/settings.json，接口不回传。"""
from __future__ import annotations

from fastapi import APIRouter, HTTPException
from pydantic import BaseModel

from ..services.sync import MODELS, SyncError, save, syncer, whoami

router = APIRouter(prefix="/api/sync", tags=["sync"])


@router.get("")
def status():
    return syncer.status()


class ConfigBody(BaseModel):
    url: str | None = None
    token: str | None = None        # None = 不改；"" = 清除
    enabled: bool | None = None
    interval_s: int | None = None


@router.put("/config")
def set_config(body: ConfigBody):
    kw = {}
    if body.url is not None:
        u = body.url.strip().rstrip("/")
        if u and not u.startswith("https://") and not u.startswith("http://127.0.0.1") and not u.startswith("http://localhost"):
            raise HTTPException(422, "同步服务地址必须是 https://（本机测试可以用 http://127.0.0.1）")
        kw["url"] = u
    if body.token is not None:
        kw["token"] = body.token.strip()
    if body.enabled is not None:
        kw["enabled"] = body.enabled
    if body.interval_s is not None:
        kw["interval_s"] = max(30, min(body.interval_s, 86400))
    save(**kw)
    return syncer.status()


@router.post("/test")
def test():
    try:
        return {"ok": True, **whoami()}
    except SyncError as e:
        return {"ok": False, "message": str(e)}


@router.post("/run")
def run():
    try:
        return {"ok": True, **syncer.run()}
    except SyncError as e:
        raise HTTPException(502, str(e))


@router.get("/conflicts")
def conflicts():
    return syncer.conflicts()


class ResolveBody(BaseModel):
    kind: str
    id: int
    use: str            # server / local


@router.post("/conflicts/resolve")
def resolve(body: ResolveBody):
    if body.kind not in MODELS or body.use not in ("server", "local"):
        raise HTTPException(422, "参数不对")
    try:
        syncer.resolve(body.kind, body.id, body.use)
    except SyncError as e:
        raise HTTPException(409, str(e))
    except Exception as e:  # noqa: BLE001  例如 agent 正在运行，删不掉
        raise HTTPException(409, str(e))
    return syncer.status()
