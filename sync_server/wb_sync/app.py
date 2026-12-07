"""同步服务的 HTTP 接口。只给各台电脑上的工作台后端调用（不是给浏览器用的），所以不开 CORS、不提供网页。

鉴权：每台设备一个令牌（Authorization: Bearer wbs_...），在 VPS 上用命令行生成；服务器只存哈希。
同一 IP 10 分钟内鉴权失败 20 次后暂时拒绝（经过 Cloudflare 时按 CF-Connecting-IP 计）。
"""
from __future__ import annotations

import re
import time
from collections import defaultdict, deque
from pathlib import Path

from fastapi import Depends, FastAPI, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from .store import KINDS, MAX_RECORD_BYTES, Store

UID_RE = re.compile(r"^[0-9a-f]{32}$")
MAX_BODY = 8 * 1024 * 1024


class PushItem(BaseModel):
    kind: str
    uid: str
    base_rev: int = 0
    deleted: bool = False
    data: dict = Field(default_factory=dict)


class PushBody(BaseModel):
    records: list[PushItem] = Field(default_factory=list, max_length=500)


def create_app(data_dir: Path, trust_cf: bool = True) -> FastAPI:
    store = Store(data_dir)
    app = FastAPI(title="wb-sync", docs_url=None, redoc_url=None, openapi_url=None)
    app.state.store = store
    fails: dict[str, deque] = defaultdict(deque)

    def client_ip(req: Request) -> str:
        if trust_cf and req.headers.get("cf-connecting-ip"):
            return req.headers["cf-connecting-ip"]
        return req.client.host if req.client else "?"

    @app.middleware("http")
    async def limits(req: Request, call_next):
        if int(req.headers.get("content-length") or 0) > MAX_BODY:
            return JSONResponse({"detail": "请求太大"}, status_code=413)
        resp = await call_next(req)
        resp.headers["Cache-Control"] = "no-store"
        resp.headers["X-Content-Type-Options"] = "nosniff"
        return resp

    def check(req: Request, token: str) -> str:
        """令牌 → 设备名。失败计数按 IP，10 分钟内 20 次后暂时拒绝。"""
        ip = client_ip(req)
        q = fails[ip]
        now = time.time()
        while q and now - q[0] > 600:
            q.popleft()
        if len(q) >= 20:
            raise HTTPException(429, "鉴权失败太多次，10 分钟后再试")
        device = store.check_token(token, ip)
        if device is None:
            q.append(now)
            raise HTTPException(401, "令牌无效或已吊销")
        return device

    def auth(req: Request) -> str:
        h = req.headers.get("authorization", "")
        return check(req, h[7:].strip() if h.lower().startswith("bearer ") else "")

    @app.get("/healthz")
    def healthz():
        return {"ok": True}

    @app.get("/api/v1/whoami")
    def whoami(device: str = Depends(auth)):
        return {"device": device, "server_time": time.time(), "seq": store.seq()}

    @app.get("/api/v1/pull")
    def pull(since: int = Query(0, ge=0), limit: int = Query(500, ge=1, le=2000), device: str = Depends(auth)):
        records, nxt, more = store.pull(since, limit)
        return {"records": records, "next": nxt, "more": more, "server_seq": store.seq()}

    @app.post("/api/v1/push")
    def push(body: PushBody, device: str = Depends(auth)):
        import json

        for it in body.records:
            if it.kind not in KINDS:
                raise HTTPException(422, f"不支持的数据类型：{it.kind}")
            if not UID_RE.match(it.uid):
                raise HTTPException(422, f"uid 格式不对：{it.uid}")
            if len(json.dumps(it.data, ensure_ascii=False).encode()) > MAX_RECORD_BYTES:
                raise HTTPException(413, f"{it.kind} {it.uid} 太大（上限 256 KB）")
        return {"results": store.push([it.model_dump() for it in body.records], device)}

    # ------------------------------------------------------------ 免安装包下载
    # 访问不了 GitHub 的电脑：打好的 zip 放到 <数据目录>/downloads，用浏览器下载。
    # 浏览器弹出登录框：用户名随便填，密码填这台电脑的令牌（HTTP Basic，经 HTTPS 传输）。
    def download_auth(req: Request) -> str:
        import base64

        h = req.headers.get("authorization", "")
        token = ""
        if h.lower().startswith("basic "):
            try:
                token = base64.b64decode(h[6:]).decode().partition(":")[2].strip()
            except Exception:  # noqa: BLE001
                token = ""
        elif h.lower().startswith("bearer "):
            token = h[7:].strip()
        try:
            return check(req, token)
        except HTTPException as e:
            if e.status_code == 401:
                raise HTTPException(401, "需要令牌", headers={"WWW-Authenticate": 'Basic realm="workbench", charset="UTF-8"'})
            raise

    downloads = Path(data_dir) / "downloads"

    @app.get("/download/")
    def download_index(device: str = Depends(download_auth)):
        from fastapi.responses import HTMLResponse
        from html import escape

        files = sorted(downloads.glob("*"), key=lambda f: f.stat().st_mtime, reverse=True) if downloads.is_dir() else []
        rows = "".join(f'<li><a href="/download/{escape(f.name)}">{escape(f.name)}</a> · {f.stat().st_size / 1048576:.1f} MB · '
                       f'{time.strftime("%Y-%m-%d %H:%M", time.localtime(f.stat().st_mtime))}</li>' for f in files if f.is_file())
        return HTMLResponse(f"<!doctype html><meta charset=utf-8><title>工作台下载</title><body style='font:14px sans-serif;padding:24px'>"
                            f"<h3>工作台免安装版</h3><ul>{rows or '<li>还没有上传</li>'}</ul>"
                            f"<p>下载后核对同名 .sha256 文件里的校验值。</p></body>")

    @app.get("/download/{name}")
    def download_file(name: str, device: str = Depends(download_auth)):
        from fastapi.responses import FileResponse

        f = (downloads / name).resolve()
        if f.parent != downloads.resolve() or not f.is_file():
            raise HTTPException(404, "没有这个文件")
        return FileResponse(f, filename=name)

    @app.get("/api/v1/history/{kind}/{uid}")
    def history(kind: str, uid: str, device: str = Depends(auth)):
        if kind not in KINDS or not UID_RE.match(uid):
            raise HTTPException(422, "参数不对")
        return store.history(kind, uid)

    return app
