"""第四期：发布流水线。用本地裸仓库当远程、假 gh 脚本，不碰真实 GitHub。"""
import os
import stat
import subprocess
import sys
import tempfile
import time
from pathlib import Path

from fastapi.testclient import TestClient

from app.main import app

VERSION_H = "#define MAJOR_VERSION   (0x01)  // 主版本\r\n#define MINOR_VERSION   (V_X)\r\n#define V_X (0x04)\r\n#define REVISION_VERSION (0x06) // 修订\r\n"


def sh(cwd, *args):
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True).stdout.decode()


def setup_repo():
    root = Path(tempfile.mkdtemp(prefix="wb-rel-"))
    remote = root / "remote.git"
    repo = root / "repo"
    sh(root, "git", "init", "-q", "--bare", "-b", "main", str(remote))
    repo.mkdir()
    (repo / "version.h").write_bytes(VERSION_H.encode("gb18030"))
    (repo / ".gitignore").write_text("/build/\n")
    sh(repo, "git", "init", "-q", "-b", "main")
    sh(repo, "git", "config", "user.name", "t")
    sh(repo, "git", "config", "user.email", "t@t")
    sh(repo, "git", "add", ".")
    sh(repo, "git", "commit", "-qm", "init")
    sh(repo, "git", "remote", "add", "origin", str(remote))
    sh(repo, "git", "push", "-q", "origin", "main")
    # 用户工作区里有未提交改动：发布不能碰它
    (repo / "dirty.txt").write_text("用户正在改的东西")
    # 假 gh
    bin_dir = root / "bin"
    bin_dir.mkdir()
    gh = bin_dir / "gh"
    gh.write_text('#!/bin/sh\necho "$@" >> "$GH_LOG"\n[ "$1" = auth ] && exit 0\n'
                  '[ "$1" = release ] && echo "https://github.com/t/r/releases/tag/$3" && exit 0\nexit 1\n')
    gh.chmod(gh.stat().st_mode | stat.S_IEXEC)
    return root, repo, remote, bin_dir


BUILD = (f'"{sys.executable}" -c "import os; os.makedirs(\'build\', exist_ok=True); '
         "open('build/fw.elf','wb').write(b'ELF'); open('build/fw.hex','w').write(':00000001FF'); "
         "print('  FLASH:  1000 B  4 KB  24.41%')\"")


def wait(fn, ok, timeout=60):
    t0 = time.time()
    while time.time() - t0 < timeout:
        v = fn()
        if ok(v):
            return v
        time.sleep(0.2)
    raise AssertionError(v)


def test_release_flow(monkeypatch):
    from app import config

    root, repo, remote, bin_dir = setup_repo()
    monkeypatch.setattr(config, "EXTRA_PATH", [str(bin_dir)])
    log = root / "gh.log"
    monkeypatch.setenv("GH_LOG", str(log))

    with TestClient(app) as c:
        pid = c.post("/api/projects", json={
            "name": "R", "local_path": str(repo), "build_command": BUILD, "artifact_path": "build/fw.elf",
            "repo_url": "t/r", "version_file": "version.h", "version_bump": "REVISION_VERSION",
            "tag_template": "v{MAJOR_VERSION}.{MINOR_VERSION}.{REVISION_VERSION}",
        }).json()["id"]
        rids = []
        for title in ("功能 A", "修复 B"):
            rid = c.post("/api/requirements", json={"project_id": pid, "title": title}).json()["id"]
            c.post(f"/api/requirements/{rid}/implement", json={})
            wait(lambda: c.get(f"/api/requirements/{rid}").json()["status"], lambda s: s in ("review", "failed"))
            c.patch(f"/api/requirements/{rid}", json={"status": "ready"})
            rids.append(rid)

        d = c.post(f"/api/projects/{pid}/releases/draft", json={"requirement_ids": rids}).json()
        assert d["version"]["tag"] == "v1.4.7" and d["version"]["suggested"] == {"REVISION_VERSION": 7}
        assert d["problems"] == [] and d["remote"] == str(remote) and d["gh_ready"] is True
        assert all(r["conflicts"] == [] for r in d["requirements"])
        assert "功能 A" in d["notes"]

        ai = c.post(f"/api/projects/{pid}/releases/ai-notes", json={"notes": d["notes"], "requirement_ids": rids}).json()
        assert "mock" in ai["notes"]

        rel = c.post(f"/api/projects/{pid}/releases", json={
            "requirement_ids": rids, "tag": "v1.4.7", "title": "测试发布", "notes": d["notes"],
            "version_changes": {"REVISION_VERSION": 7}}).json()
        rel = wait(lambda: c.get(f"/api/releases/{rel['id']}").json(), lambda r: r["status"] in ("succeeded", "failed"))
        ev = c.get(f"/api/releases/{rel['id']}/events").json()["events"]
        assert rel["status"] == "succeeded", (rel["error"], [e.get("text") for e in ev])
        assert rel["pushed"] and rel["url"] == "https://github.com/t/r/releases/tag/v1.4.7"

        # tag 和远程 main 都指向发布提交；版本号已改、保留 CRLF/GBK
        commit = rel["commit"]
        assert sh(repo, "git", "rev-parse", "v1.4.7^{commit}").strip() == commit
        assert sh(remote, "git", "rev-parse", "main").strip() == commit
        assert sh(remote, "git", "rev-parse", "v1.4.7^{commit}").strip() == commit
        vh = subprocess.run(["git", "show", f"{commit}:version.h"], cwd=repo, capture_output=True).stdout
        assert b"#define REVISION_VERSION (0x07) // " in vh and vh.count(b"\r\n") == 4
        files = sh(repo, "git", "ls-tree", "--name-only", commit).split()
        assert {f"WB_MOCK_REQ{rids[0]}.md", f"WB_MOCK_REQ{rids[1]}.md"} <= set(files)

        # 用户工作区和本地 main 没动
        assert (repo / "dirty.txt").exists() and not (repo / f"WB_MOCK_REQ{rids[0]}.md").exists()
        assert b"(0x06)" in (repo / "version.h").read_bytes()

        # gh 带了说明和附件
        calls = log.read_text()
        assert "release create v1.4.7" in calls and "--repo t/r" in calls and "fw.hex" in calls and "TEST_REPORT.md" in calls

        # 归档、需求状态、分支清理
        arch = Path(rel["archive_dir"])
        assert {"RELEASE_NOTES.md", "TEST_REPORT.md", "fw.elf", "fw.hex"} <= {p.name for p in arch.iterdir()}
        assert "### 构建信息" in (arch / "RELEASE_NOTES.md").read_text()
        for rid in rids:
            assert c.get(f"/api/requirements/{rid}").json()["status"] == "released"
        assert not sh(repo, "git", "branch", "--list", "wb/*").strip()
        assert "release" not in sh(repo, "git", "worktree", "list")

        # 同一个 tag 不能再发
        assert c.post(f"/api/projects/{pid}/releases", json={"requirement_ids": rids, "tag": "v1.4.7"}).status_code == 409


def test_release_refuses_when_remote_ahead(monkeypatch):
    from app import config

    root, repo, remote, bin_dir = setup_repo()
    monkeypatch.setattr(config, "EXTRA_PATH", [str(bin_dir)])
    monkeypatch.setenv("GH_LOG", str(root / "gh.log"))
    # 别人往远程推了一个提交
    other = root / "other"
    sh(root, "git", "clone", "-q", str(remote), str(other))
    (other / "x.txt").write_text("x")
    sh(other, "git", "add", ".")
    sh(other, "git", "-c", "user.name=o", "-c", "user.email=o@o", "commit", "-qm", "other")
    sh(other, "git", "push", "-q", "origin", "main")

    with TestClient(app) as c:
        pid = c.post("/api/projects", json={"name": "R2", "local_path": str(repo), "build_command": BUILD,
                                            "artifact_path": "build/fw.elf"}).json()["id"]
        rid = c.post("/api/requirements", json={"project_id": pid, "title": "A"}).json()["id"]
        c.post(f"/api/requirements/{rid}/implement", json={})
        wait(lambda: c.get(f"/api/requirements/{rid}").json()["status"], lambda s: s in ("review", "failed"))
        c.patch(f"/api/requirements/{rid}", json={"status": "ready"})
        rel = c.post(f"/api/projects/{pid}/releases", json={"requirement_ids": [rid], "tag": "v0.1.0"}).json()
        rel = wait(lambda: c.get(f"/api/releases/{rel['id']}").json(), lambda r: r["status"] in ("succeeded", "failed"))
        assert rel["status"] == "failed" and "git pull" in rel["error"]
        assert not sh(repo, "git", "tag", "--list", "v0.1.0").strip()          # 没留下 tag
        assert c.get(f"/api/requirements/{rid}").json()["status"] == "ready"   # 需求状态不变
        assert "release" not in sh(repo, "git", "worktree", "list")
