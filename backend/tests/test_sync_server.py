"""VPS 同步服务：令牌、拉取 / 推送、乐观并发冲突、历史、备份、鉴权失败限流。"""
import sys
import tempfile
from pathlib import Path

from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "sync_server"))
from wb_sync.app import create_app  # noqa: E402

U1, U2 = "a" * 32, "b" * 32


def make():
    d = Path(tempfile.mkdtemp(prefix="wbs-"))
    app = create_app(d, trust_cf=True)
    tok = app.state.store.add_token("company-pc")
    return d, app, TestClient(app), {"Authorization": f"Bearer {tok}"}


def test_push_pull_conflict_history_backup():
    d, app, c, h = make()
    assert c.get("/healthz").json() == {"ok": True}
    assert c.get("/api/v1/whoami").status_code == 401
    assert c.get("/api/v1/whoami", headers=h).json()["device"] == "company-pc"
    r = c.post("/api/v1/push", headers=h, json={"records": [
        {"kind": "project", "uid": U1, "base_rev": 0, "data": {"name": "demo"}},
        {"kind": "requirement", "uid": U2, "base_rev": 0, "data": {"title": "修 CRC", "project": U1}}]}).json()["results"]
    assert [x["status"] for x in r] == ["ok", "ok"] and r[1]["seq"] == 2
    p = c.get("/api/v1/pull", headers=h, params={"since": 0}).json()
    assert [x["uid"] for x in p["records"]] == [U1, U2] and p["next"] == 2 and not p["more"]
    assert c.get("/api/v1/pull", headers=h, params={"since": 2}).json()["records"] == []
    # 基于旧版本修改 → 冲突，返回服务器版本
    ok = c.post("/api/v1/push", headers=h, json={"records": [{"kind": "project", "uid": U1, "base_rev": 1, "data": {"name": "demo v2"}}]}).json()["results"][0]
    assert ok["status"] == "ok" and ok["rev"] == 2
    cf = c.post("/api/v1/push", headers=h, json={"records": [{"kind": "project", "uid": U1, "base_rev": 1, "data": {"name": "另一台改的"}}]}).json()["results"][0]
    assert cf["status"] == "conflict" and cf["server"]["data"]["name"] == "demo v2"
    # 同样内容重试不算冲突
    assert c.post("/api/v1/push", headers=h, json={"records": [{"kind": "project", "uid": U1, "base_rev": 1, "data": {"name": "demo v2"}}]}).json()["results"][0]["status"] == "noop"
    # 删除是一条 deleted 记录；历史全部保留
    c.post("/api/v1/push", headers=h, json={"records": [{"kind": "requirement", "uid": U2, "base_rev": 1, "deleted": True}]})
    assert c.get("/api/v1/pull", headers=h, params={"since": 3}).json()["records"][0]["deleted"] is True
    hist = c.get(f"/api/v1/history/requirement/{U2}", headers=h).json()
    assert [x["rev"] for x in hist] == [2, 1] and hist[1]["data"]["title"] == "修 CRC"
    # 参数校验
    assert c.post("/api/v1/push", headers=h, json={"records": [{"kind": "secret", "uid": U1}]}).status_code == 422
    assert c.post("/api/v1/push", headers=h, json={"records": [{"kind": "project", "uid": "../x"}]}).status_code == 422
    assert c.post("/api/v1/push", headers=h, json={"records": [{"kind": "project", "uid": U1, "data": {"x": "y" * 300000}}]}).status_code == 413
    # 在线备份
    b = app.state.store.backup(d / "backups", keep=2)
    assert b.is_file() and b.stat().st_size > 0
    # 吊销
    app.state.store.revoke_token("company-pc")
    assert c.get("/api/v1/whoami", headers=h).status_code == 401
    assert "hash" not in str(app.state.store.list_tokens())


def test_auth_rate_limit():
    _, _, c, _ = make()
    bad = {"Authorization": "Bearer wbs_wrong", "CF-Connecting-IP": "203.0.113.9"}
    codes = [c.get("/api/v1/whoami", headers=bad).status_code for _ in range(21)]
    assert codes[:20] == [401] * 20 and codes[20] == 429
    # 别的 IP 不受影响
    assert c.get("/api/v1/whoami", headers={"Authorization": "Bearer wbs_wrong", "CF-Connecting-IP": "203.0.113.10"}).status_code == 401


def test_cli_token(tmp_path, monkeypatch, capsys):
    from wb_sync.__main__ import main

    monkeypatch.setenv("WB_SYNC_DATA", str(tmp_path))
    monkeypatch.setattr(sys, "argv", ["wb_sync", "token", "add", "home-mac"])
    assert main() == 0
    tok = capsys.readouterr().out.strip()
    assert tok.startswith("wbs_") and len(tok) > 40
    monkeypatch.setattr(sys, "argv", ["wb_sync", "token", "add", "home-mac"])
    assert main() == 1
    monkeypatch.setattr(sys, "argv", ["wb_sync", "token", "list"])
    main()
    assert tok not in capsys.readouterr().out


def test_download_basic_auth():
    import base64

    d, app, c, h = make()
    (d / "downloads").mkdir()
    (d / "downloads" / "workbench-win64-test.zip").write_bytes(b"PK\x03\x04zip")
    r = c.get("/download/")
    assert r.status_code == 401 and r.headers["www-authenticate"].startswith("Basic")
    tok = h["Authorization"][7:]
    basic = {"Authorization": "Basic " + base64.b64encode(f"me:{tok}".encode()).decode()}
    assert "workbench-win64-test.zip" in c.get("/download/", headers=basic).text
    assert c.get("/download/workbench-win64-test.zip", headers=basic).content == b"PK\x03\x04zip"
    assert c.get("/download/..%2Fsync.db", headers=basic).status_code == 404
    bad = {"Authorization": "Basic " + base64.b64encode(b"me:wbs_nope").decode()}
    assert c.get("/download/workbench-win64-test.zip", headers=bad).status_code == 401


def test_cli_token_out_file(tmp_path, monkeypatch, capsys):
    from wb_sync.__main__ import main

    monkeypatch.setenv("WB_SYNC_DATA", str(tmp_path))
    out = tmp_path / "tokens" / "company-pc.txt"
    monkeypatch.setattr(sys, "argv", ["wb_sync", "token", "add", "company-pc", "--out", str(out)])
    assert main() == 0
    printed = capsys.readouterr().out
    tok = out.read_text().strip()
    assert tok.startswith("wbs_") and tok not in printed and (out.stat().st_mode & 0o777) == 0o600
