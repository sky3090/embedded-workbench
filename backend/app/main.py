from __future__ import annotations

import hmac
from contextlib import asynccontextmanager

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from . import config
from .config import FRONTEND_DIST
from .db import init_db
from .routers import analysis, can, chats, env, sync, kb, overview, projects, releases, replay, requirements, runs, source, term, tests
from .services.runner import runner


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    runner.start()
    from .services.sync import syncer

    syncer.start()
    yield
    syncer.stop()
    runner.stop()
    from .can.session import session as can_session

    can_session.close()
    from .terminal.session import terms

    terms.close_all()
    from .analysis.watch import watches

    watches.stop_all()


app = FastAPI(title="Workbench", lifespan=lifespan)


@app.middleware("http")
async def require_token(request: Request, call_next):
    """设置了 WB_TOKEN 时，/api 需要令牌（Bearer 头或 ?token=）。/api/auth/check 用于前端探测。"""
    if config.TOKEN and request.url.path.startswith("/api/"):
        auth = request.headers.get("authorization", "")
        given = auth[7:] if auth.lower().startswith("bearer ") else request.query_params.get("token", "")
        if not hmac.compare_digest(given.encode(), config.TOKEN.encode()):
            return JSONResponse({"detail": "需要访问令牌"}, status_code=401)
    return await call_next(request)


@app.get("/api/auth/check")
def auth_check():
    return {"ok": True, "token_required": bool(config.TOKEN)}


app.include_router(overview.router)
app.include_router(projects.router)
app.include_router(requirements.router)
app.include_router(source.router)
app.include_router(runs.router)
app.include_router(tests.router)
app.include_router(releases.router)
app.include_router(kb.router)
app.include_router(chats.router)
app.include_router(can.router)
app.include_router(replay.router)
app.include_router(term.router)
app.include_router(analysis.router)
app.include_router(env.router)
app.include_router(sync.router)


# 生产模式：托管前端构建产物，非 /api 路径都回落到 index.html（前端路由）
if FRONTEND_DIST.is_dir():
    app.mount("/assets", StaticFiles(directory=FRONTEND_DIST / "assets"), name="assets")

    @app.get("/{full_path:path}", include_in_schema=False)
    def spa(full_path: str):
        if full_path.startswith("api/"):
            raise HTTPException(404)
        f = (FRONTEND_DIST / full_path).resolve()
        if full_path and f.is_file() and FRONTEND_DIST in f.parents:
            return FileResponse(f)
        return FileResponse(FRONTEND_DIST / "index.html")
