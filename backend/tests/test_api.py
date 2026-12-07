import subprocess
import tempfile
from pathlib import Path

from fastapi.testclient import TestClient

from app.main import app


def make_repo() -> Path:
    root = Path(tempfile.mkdtemp(prefix="wb-repo-"))
    (root / "src").mkdir()
    (root / ".vscode").mkdir()
    (root / ".vscode" / "settings.json").write_text("{}")
    (root / "src" / "main.c").write_bytes("int main(void) { return 0; } // 主函数\r\n".encode("gb18030"))
    (root / "fw.bin").write_bytes(b"\x00\x01\x02")
    subprocess.run(["git", "init", "-q"], cwd=root, check=True)
    subprocess.run(["git", "add", "."], cwd=root, check=True)
    subprocess.run(
        ["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "初始提交"], cwd=root, check=True
    )
    return root


def test_flow():
    repo = make_repo()
    with TestClient(app) as c:
        r = c.post("/api/projects", json={"name": "Demo", "local_path": str(repo), "focus": True})
        assert r.status_code == 201, r.text
        pid = r.json()["id"]
        assert r.json()["path_ok"] is True

        # 需求
        r = c.post("/api/requirements", json={"project_id": pid, "title": "降低电流环抖动", "acceptance": "< 0.3us"})
        assert r.status_code == 201
        rid = r.json()["id"]
        c.post("/api/requirements", json={"project_id": pid, "title": "缺陷A", "kind": "bug"})
        r = c.patch(f"/api/requirements/{rid}", json={"status": "released"})
        assert r.json()["status"] == "released"

        p = c.get(f"/api/projects/{pid}").json()
        assert p["progress"] == 50
        ov = c.get("/api/overview").json()
        assert ov["focus_project"]["id"] == pid and ov["open_bug_count"] == 1

        # 源码浏览
        tree = c.get(f"/api/projects/{pid}/source/tree").json()["entries"]
        names = [e["name"] for e in tree]
        assert names[0] in (".vscode", "src") and ".git" not in names
        sub = c.get(f"/api/projects/{pid}/source/tree", params={"path": ".vscode"}).json()["entries"]
        assert sub[0]["path"] == ".vscode/settings.json"

        f = c.get(f"/api/projects/{pid}/source/file", params={"path": "src/main.c"}).json()
        assert f["encoding"] == "gb18030" and "主函数" in f["content"] and f["eol"] == "CRLF"
        assert c.get(f"/api/projects/{pid}/source/file", params={"path": "fw.bin"}).json()["binary"] is True
        assert c.get(f"/api/projects/{pid}/source/file", params={"path": "../etc/passwd"}).status_code == 400

        res = c.get(f"/api/projects/{pid}/source/search", params={"q": "MAIN"}).json()["results"]
        assert res and res[0]["path"] == "src/main.c" and res[0]["line"] == 1

        g = c.get(f"/api/projects/{pid}/source/git").json()
        assert g["is_repo"] and g["commits"][0]["subject"] == "初始提交"

        assert c.delete(f"/api/projects/{pid}").status_code == 204
        assert c.get("/api/requirements").json() == []


def test_kb():
    with TestClient(app) as c:
        assert c.put("/api/kb/svpwm", json={"status": "learning"}).json()["status"] == "learning"
        r = c.put("/api/kb/svpwm", json={"notes": "七段式"}).json()
        assert r["status"] == "learning" and r["notes"] == "七段式"
        assert c.get("/api/kb").json()["svpwm"]["notes"] == "七段式"
        assert c.put("/api/kb/svpwm", json={"status": "bad"}).status_code == 422


def test_chat_mock():
    import time

    with TestClient(app) as c:
        pid = c.post("/api/projects", json={"name": "C"}).json()["id"]
        cid = c.post("/api/chats", json={"project_id": pid}).json()["id"]
        assert c.post(f"/api/chats/{cid}/messages", json={"text": "帮我建一个需求：加 CRC 校验"}).status_code == 202
        for _ in range(100):
            r = c.get(f"/api/chats/{cid}/events").json()
            if not r["running"] and any(e["type"] == "text" for e in r["events"]):
                break
            time.sleep(0.05)
        types = [e["type"] for e in r["events"]]
        assert types[0] == "user" and "text" in types and "draft" in types
        # 后台任务里能读到项目字段（曾因对象分离报 DetachedInstanceError）
        assert any(e["type"] == "info" and "项目：C" in e["text"] for e in r["events"]), r["events"]
        assert not any(e["type"] == "status" and e.get("status") == "failed" for e in r["events"])
        chat = c.get(f"/api/chats/{cid}").json()
        assert chat["title"].startswith("帮我建一个需求") and chat["status"] == "idle"
        draft = next(e for e in r["events"] if e["type"] == "draft")
        c.post(f"/api/chats/{cid}/draft-created", json={"seq": draft["seq"], "requirement_id": 1})
        assert c.get(f"/api/chats/{cid}/events").json()["events"][-1]["type"] == "draft_created"
        assert c.post(f"/api/chats/{cid}/messages", json={"text": " "}).status_code == 422
        assert c.delete(f"/api/chats/{cid}").status_code == 204
