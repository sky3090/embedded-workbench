"""工作台 ⇄ 同步服务端到端：推送、无重复推送、拉取别的电脑的改动、冲突与解决、删除双向传播。

起一个真实的同步服务（uvicorn，随机端口）；“另一台电脑”直接用同步服务的接口推数据。
"""
import json
import socket
import sys
import tempfile
import threading
import time
import urllib.request
from pathlib import Path

import pytest
import uvicorn
from fastapi.testclient import TestClient

from app.main import app

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "sync_server"))
from wb_sync.app import create_app  # noqa: E402


@pytest.fixture(scope="module")
def server():
    d = Path(tempfile.mkdtemp(prefix="wbs-e2e-"))
    sapp = create_app(d)
    me = sapp.state.store.add_token("this-pc")
    other = sapp.state.store.add_token("other-pc")
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    srv = uvicorn.Server(uvicorn.Config(sapp, host="127.0.0.1", port=port, log_level="warning"))
    threading.Thread(target=srv.run, daemon=True).start()
    for _ in range(100):
        if srv.started:
            break
        time.sleep(0.05)
    yield f"http://127.0.0.1:{port}", me, other, sapp.state.store
    srv.should_exit = True


def remote(url, token, method, path, body=None):
    req = urllib.request.Request(url + path, method=method, data=json.dumps(body).encode() if body is not None else None,
                                 headers={"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return json.loads(r.read())


def server_rec(url, token, kind, uid):
    recs = remote(url, token, "GET", "/api/v1/pull?since=0&limit=2000")["records"]
    return next((r for r in recs if r["kind"] == kind and r["uid"] == uid), None)


def test_sync_end_to_end(server):
    url, me, other, _ = server
    with TestClient(app) as c:
        assert c.put("/api/sync/config", json={"url": "http://example.com"}).status_code == 422   # 必须 https
        c.put("/api/sync/config", json={"url": url, "token": "wbs_wrong"})
        assert c.post("/api/sync/test").json()["ok"] is False
        assert "令牌无效" in c.post("/api/sync/run").json()["detail"]
        st = c.put("/api/sync/config", json={"token": me}).json()
        assert st["token_set"] and st["token_tail"] == me[-4:] and "token" not in st
        assert c.post("/api/sync/test").json()["device"] == "this-pc"

        pid = c.post("/api/projects", json={"name": "同步项目", "local_path": "/only/on/this/pc", "jlink_device": "STM32F407VG",
                                            "hw_backend": "jlink", "mem_regions": "RAM 0x20000000 192K"}).json()["id"]
        rid = c.post("/api/requirements", json={"project_id": pid, "title": "电流环抖动", "description": "零等待区"}).json()["id"]
        eid = c.post(f"/api/analysis/{pid}/experiments", json={"title": "基线", "switches": {"A": 1},
                                                               "measurements": [{"name": "lat", "value": 1.3}]}).json()["id"]
        r1 = c.post("/api/sync/run").json()
        assert r1["pushed"] >= 3 and r1["conflicts"] == 0
        # 没改动时再同步：不重复推送（时间字段等不会造成来回推）
        assert c.post("/api/sync/run").json()["pushed"] == 0
        assert c.post("/api/sync/run").json()["pushed"] == 0
        st = c.get("/api/sync").json()
        assert st["pending"] == {"project": 0, "requirement": 0, "experiment": 0} and st["last_error"] == ""

        from sqlmodel import Session

        from app.db import engine
        from app.models import Experiment, Project, Requirement

        with Session(engine) as s:
            puid = s.get(Project, pid).sync_uid
            ruid = s.get(Requirement, rid).sync_uid
            euid = s.get(Experiment, eid).sync_uid
        sp = server_rec(url, other, "project", puid)
        assert sp["data"]["name"] == "同步项目" and sp["data"]["mem_regions"] == "RAM 0x20000000 192K"
        assert "local_path" not in sp["data"] and "hw_backend" not in sp["data"]      # 本机字段不上传
        assert server_rec(url, other, "experiment", euid)["data"]["measurements"][0]["value"] == 1.3

        # 另一台电脑改需求、新建需求 → 拉下来
        sr = server_rec(url, other, "requirement", ruid)
        remote(url, other, "POST", "/api/v1/push", {"records": [
            {"kind": "requirement", "uid": ruid, "base_rev": sr["rev"], "data": {**sr["data"], "title": "电流环抖动（另一台改）", "status": "testing"}},
            {"kind": "requirement", "uid": "c" * 32, "base_rev": 0, "data": {"project": puid, "title": "另一台新建的", "kind": "bug", "priority": "P1"}}]})
        r2 = c.post("/api/sync/run").json()
        assert r2["pulled"] == 2 and r2["pushed"] == 0
        reqs = {r["title"]: r for r in c.get("/api/requirements", params={"project_id": pid}).json()}
        assert reqs["电流环抖动（另一台改）"]["status"] == "testing"
        assert reqs["另一台新建的"]["kind"] == "bug" and reqs["另一台新建的"]["priority"] == "P1"
        assert c.get(f"/api/projects/{pid}").json()["local_path"] == "/only/on/this/pc"   # 本机路径不被覆盖
        assert c.post("/api/sync/run").json()["pushed"] == 0

        # 冲突：两边同时改同一条需求
        c.patch(f"/api/requirements/{rid}", json={"title": "本机改的"})
        sr = server_rec(url, other, "requirement", ruid)
        remote(url, other, "POST", "/api/v1/push", {"records": [{"kind": "requirement", "uid": ruid, "base_rev": sr["rev"], "data": {**sr["data"], "title": "另一台又改的"}}]})
        r3 = c.post("/api/sync/run").json()
        assert r3["conflicts"] == 1
        cf = c.get("/api/sync/conflicts").json()
        assert len(cf) == 1 and cf[0]["local"]["title"] == "本机改的" and cf[0]["server"]["title"] == "另一台又改的" and cf[0]["server_device"] == "other-pc"
        assert c.get(f"/api/requirements/{rid}").json()["title"] == "本机改的"    # 没解决前不覆盖本机
        c.post("/api/sync/conflicts/resolve", json={"kind": "requirement", "id": rid, "use": "local"})
        assert c.post("/api/sync/run").json()["pushed"] == 1
        assert server_rec(url, other, "requirement", ruid)["data"]["title"] == "本机改的"
        # 再来一次冲突，这次用服务器的
        c.patch(f"/api/requirements/{rid}", json={"title": "本机第二次"})
        sr = server_rec(url, other, "requirement", ruid)
        remote(url, other, "POST", "/api/v1/push", {"records": [{"kind": "requirement", "uid": ruid, "base_rev": sr["rev"], "data": {**sr["data"], "title": "另一台第二次"}}]})
        c.post("/api/sync/run")
        c.post("/api/sync/conflicts/resolve", json={"kind": "requirement", "id": rid, "use": "server"})
        assert c.get(f"/api/requirements/{rid}").json()["title"] == "另一台第二次"
        assert c.get("/api/sync").json()["conflicts"] == 0

        # 删除双向传播
        c.delete(f"/api/analysis/experiments/{eid}")
        assert c.get("/api/sync").json()["pending_deletes"] == 1
        c.post("/api/sync/run")
        assert server_rec(url, other, "experiment", euid)["deleted"] is True
        new_uid = "c" * 32
        sr = server_rec(url, other, "requirement", new_uid)
        remote(url, other, "POST", "/api/v1/push", {"records": [{"kind": "requirement", "uid": new_uid, "base_rev": sr["rev"], "deleted": True}]})
        assert c.post("/api/sync/run").json()["deleted"] == 1
        titles = [r["title"] for r in c.get("/api/requirements", params={"project_id": pid}).json()]
        assert "另一台新建的" not in titles

        # 新电脑：项目从服务器来，仓库路径要自己填
        new_p = "d" * 32
        remote(url, other, "POST", "/api/v1/push", {"records": [{"kind": "project", "uid": new_p, "base_rev": 0, "data": {"name": "家里建的项目", "build_command": "cmake --build build"}}]})
        c.post("/api/sync/run")
        p = next(x for x in c.get("/api/projects").json() if x["name"] == "家里建的项目")
        assert p["local_path"] == "" and p["build_command"] == "cmake --build build" and p["hw_backend"] == "sim"
        c.put("/api/sync/config", json={"url": "", "token": ""})


def test_server_restored_from_backup(server):
    """服务器恢复成更早的备份（这里直接清空）：客户端发现序号变小，重新逐条对齐，不漏数据、不静默分叉。"""
    url, me, other, store = server
    with TestClient(app) as c:
        c.put("/api/sync/config", json={"url": url, "token": me})
        pid = c.post("/api/projects", json={"name": "恢复测试"}).json()["id"]
        c.post("/api/requirements", json={"project_id": pid, "title": "恢复前的需求"})
        c.post("/api/sync/run")
        # 模拟恢复到一个空的备份：records、history、序号一起回到初始状态（真实恢复时三者也是一致的）
        store.db.execute("DELETE FROM records")
        store.db.execute("DELETE FROM history")
        store.db.execute("UPDATE meta SET v='0' WHERE k='seq'")
        remote(url, other, "POST", "/api/v1/push", {"records": [{"kind": "project", "uid": "e" * 32, "base_rev": 0, "data": {"name": "恢复后别处新建"}}]})
        r = c.post("/api/sync/run").json()
        assert r["server_reset"] is True and r["pulled"] == 1 and r["conflicts"] == 0 and r["pushed"] >= 2
        names = [x["data"].get("name") or x["data"].get("title") for x in remote(url, other, "GET", "/api/v1/pull?since=0&limit=2000")["records"]]
        assert "恢复测试" in names and "恢复前的需求" in names and "恢复后别处新建" in names
        assert c.post("/api/sync/run").json()["pushed"] == 0
        c.put("/api/sync/config", json={"url": "", "token": ""})
