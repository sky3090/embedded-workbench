import subprocess
import sys
import tempfile
import time
from pathlib import Path

from fastapi.testclient import TestClient

from app.main import app
from app.services import gitops


def sh(cwd, *args):
    subprocess.run(args, cwd=cwd, check=True, capture_output=True)


def make_repo() -> Path:
    root = Path(tempfile.mkdtemp(prefix="wb-pipe-"))
    (root / "src").mkdir()
    (root / "src" / "a.c").write_bytes("int a;\r\n// 注释\r\n".encode("gb18030"))
    (root / ".gitignore").write_text("/build/\n")
    sh(root, "git", "init", "-q", "-b", "main")
    sh(root, "git", "add", ".")
    sh(root, "git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init")
    return root


def wait(c: TestClient, rid: int, statuses: set[str], timeout=30) -> dict:
    t0 = time.time()
    while time.time() - t0 < timeout:
        r = c.get(f"/api/requirements/{rid}").json()
        if r["status"] in statuses:
            return r
        time.sleep(0.2)
    raise AssertionError(f"超时，当前状态 {r['status']}")


def test_normalize_files():
    repo = make_repo()
    base = gitops.rev_parse(repo, "HEAD")
    # agent 用 UTF-8 + LF 重写了 GBK + CRLF 的文件
    (repo / "src" / "a.c").write_bytes("int a;\n// 注释\nint b;\n".encode("utf-8"))
    (repo / "src" / "b.c").write_bytes(b"int c;\n")  # 新文件，跟随同目录 a.c 的 CRLF
    fixed = gitops.normalize_files(repo, base, ["src/a.c", "src/b.c"])
    assert sorted(fixed) == ["src/a.c", "src/b.c"]
    assert (repo / "src" / "a.c").read_bytes() == "int a;\r\n// 注释\r\nint b;\r\n".encode("gb18030")
    assert (repo / "src" / "b.c").read_bytes() == b"int c;\r\n"


def test_pipeline_mock():
    repo = make_repo()
    build_cmd = f'"{sys.executable}" -c "print(\'  FLASH:  1000 B  4 KB  24.41%\'); print(\'x.c:1:1: warning: w\')"'
    with TestClient(app) as c:
        pid = c.post("/api/projects", json={"name": "T", "local_path": str(repo), "build_command": build_cmd}).json()["id"]
        rid = c.post("/api/requirements", json={"project_id": pid, "title": "加一个文件"}).json()["id"]

        r = c.post(f"/api/requirements/{rid}/implement", json={})
        assert r.status_code == 201, r.text
        run_id = r.json()["id"]
        req = wait(c, rid, {"review", "failed"})
        assert req["status"] == "review", c.get(f"/api/runs/{run_id}").json()
        assert req["branch"] == f"wb/req-{rid}" and req["head_commit"] != req["base_commit"]

        run = c.get(f"/api/runs/{run_id}").json()
        assert run["status"] == "succeeded" and run["commit"]
        ev = c.get(f"/api/runs/{run_id}/events").json()["events"]
        assert any(e["type"] == "phase" and e["text"] == "基线构建" for e in ev)

        builds = c.get("/api/builds", params={"requirement_id": rid}).json()
        kinds = sorted(b["kind"] for b in builds)
        assert kinds == ["agent", "baseline", "final"]
        final = next(b for b in builds if b["kind"] == "final")
        assert final["status"] == "passed" and final["warnings"] == 1
        assert final["memory"][0] == {"region": "FLASH", "used": 1000, "size": 4096, "percent": 24.41}
        log = c.get(f"/api/builds/{final['id']}/log").json()
        assert "FLASH" in log["text"]

        d = c.get(f"/api/requirements/{rid}/diff").json()
        assert [f["path"] for f in d["files"]] == [f"WB_MOCK_REQ{rid}.md"]
        fd = c.get(f"/api/requirements/{rid}/diff/file", params={"path": f"WB_MOCK_REQ{rid}.md"}).json()
        assert fd["old"] == "" and "加一个文件" in fd["new"]

        # 用户工作区不受影响
        assert not (repo / f"WB_MOCK_REQ{rid}.md").exists()

        # 驳回必须写意见
        assert c.post(f"/api/requirements/{rid}/reject", json={"feedback": ""}).status_code == 422
        r = c.post(f"/api/requirements/{rid}/reject", json={"feedback": "再改改"})
        assert r.status_code == 201
        wait(c, rid, {"review", "failed"})
        runs = c.get("/api/runs", params={"requirement_id": rid}).json()
        assert len(runs) == 2 and runs[0]["feedback"] == "再改改"
        # 基线只构建一次
        assert sum(b["kind"] == "baseline" for b in c.get("/api/builds", params={"requirement_id": rid}).json()) == 1

        # 批准 → 自动上板测试；这个仓库没有 ELF，测试会失败并说明原因
        assert c.post(f"/api/requirements/{rid}/approve").json()["status"] == "testing"
        assert wait(c, rid, {"failed", "ready"})["status"] == "failed"
        test_run = c.get("/api/runs", params={"requirement_id": rid}).json()[0]
        assert test_run["kind"] == "test" and "找不到固件" in test_run["error"]

        # 放弃：删除 worktree 和分支
        assert c.post(f"/api/requirements/{rid}/discard").json()["status"] == "pending"
        assert not gitops.git(repo, "branch", "--list", f"wb/req-{rid}").strip()

        st = c.get("/api/system/status").json()
        assert st["agent"]["mode"] == "mock"


def test_token(monkeypatch):
    from app import config

    monkeypatch.setattr(config, "TOKEN", "s3cret")
    with TestClient(app) as c:
        assert c.get("/api/overview").status_code == 401
        assert c.get("/api/overview", headers={"Authorization": "Bearer s3cret"}).status_code == 200
        assert c.get("/api/overview", params={"token": "s3cret"}).status_code == 200
        assert c.get("/api/overview", params={"token": "bad"}).status_code == 401


def test_changed_warnings(tmp_path):
    from app.services.builder import run_build

    lines = [
        "/abs/proj/src/a.c:3:1: warning: unused",
        "C:\\proj\\src\\a.c:4:1: warning: win path",
        "src/other.c:1:1: warning: not mine",
        "    9 | #error quoted source line",
    ]
    script = tmp_path / "out.py"
    script.write_text("".join(f"print({l!r})\n" for l in lines))
    r = run_build(project_id=1, cwd=tmp_path, command=f'"{sys.executable}" "{script}"', kind="final", focus_paths=["src/a.c"])
    assert r.passed and r.warnings == 3 and r.errors == 0
    assert len(r.changed_warning_lines) == 2
