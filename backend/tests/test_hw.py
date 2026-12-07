"""第三期：ELF 解析、模拟后端、上板测试流水线（mock agent + 人工确认）。需要 arm-none-eabi-gcc。"""
import os
import shutil
import subprocess
import tempfile
import time
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app.main import app

TOOLCHAIN = [os.path.expanduser("~/.local/arm-gnu-toolchain/bin")]
GCC = shutil.which("arm-none-eabi-gcc", path=os.pathsep.join(TOOLCHAIN + [os.environ.get("PATH", "")]))
pytestmark = pytest.mark.skipif(GCC is None, reason="没有 arm-none-eabi-gcc")

SRC = r"""
typedef struct { float a; unsigned int b; short arr[3]; } Stat;
volatile Stat g_s = { 1.5f, 7u, {1, -2, 3} };
volatile int g_enable = 0;
volatile unsigned char g_mode = 2;
int main(void) { for (;;) { } }
void _start(void) { main(); }
"""


def make_repo() -> Path:
    root = Path(tempfile.mkdtemp(prefix="wb-hw-"))
    (root / "src").mkdir()
    (root / "src" / "main.c").write_text(SRC)
    (root / ".gitignore").write_text("/build/\n")
    subprocess.run(["git", "init", "-q", "-b", "main"], cwd=root, check=True)
    subprocess.run(["git", "add", "."], cwd=root, check=True)
    subprocess.run(["git", "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"], cwd=root, check=True)
    return root


BUILD = (
    f'mkdir -p build && "{GCC}" -g -O0 -nostdlib -mcpu=cortex-m4 -mthumb '
    "-Wl,-Ttext=0x08000000 -Wl,-Tdata=0x20000000 src/main.c -o build/fw.elf"
)


def test_elf_and_sim(tmp_path):
    repo = make_repo()
    subprocess.run(BUILD, shell=True, cwd=repo, check=True)
    from app.hardware import elfsyms
    from app.hardware.backends import SimBackend

    syms = elfsyms.load(repo / "build" / "fw.elf")
    assert {"g_s", "g_enable", "g_mode"} <= set(syms.vars)
    leaf = syms.resolve("g_s.arr[1]")
    assert leaf.type.size == 2 and leaf.type.encoding == "int"
    assert [l.path for l in syms.leaves("g_s")] == ["g_s.a", "g_s.b", "g_s.arr[0]", "g_s.arr[1]", "g_s.arr[2]"]
    with pytest.raises(KeyError):
        syms.resolve("g_s.nope")

    sim = SimBackend("g_s.b = 40 + 2")
    sim.connect()
    sim.flash(repo / "build" / "fw.elf", syms)
    s = syms.resolve("g_s.a")
    assert elfsyms.decode(s.type, sim.read_mem(s.addr, 4)) == 1.5
    a1 = syms.resolve("g_s.arr[1]")
    assert elfsyms.decode(a1.type, sim.read_mem(a1.addr, 2)) == -2
    sim.write_mem(a1.addr, elfsyms.encode(a1.type, -7))
    assert elfsyms.decode(a1.type, sim.read_mem(a1.addr, 2)) == -7
    assert sim.override_value("g_s.b") == 42


def wait_status(c, rid, statuses, timeout=60):
    t0 = time.time()
    while time.time() - t0 < timeout:
        r = c.get(f"/api/requirements/{rid}").json()
        if r["status"] in statuses:
            return r
        time.sleep(0.2)
    raise AssertionError(r["status"])


def test_test_pipeline_with_confirm(monkeypatch):
    from app import config

    monkeypatch.setattr(config, "EXTRA_PATH", TOOLCHAIN)
    repo = make_repo()
    with TestClient(app) as c:
        pid = c.post("/api/projects", json={
            "name": "HW", "local_path": str(repo), "build_command": BUILD, "artifact_path": "build/fw.elf",
            "hw_backend": "sim", "hw_writable": "g_*", "hw_power_vars": "g_enable",
            "hw_safe_state": "g_enable = 0", "hw_sim_overrides": "g_s.a = 2.5",
        }).json()["id"]
        rid = c.post("/api/requirements", json={"project_id": pid, "title": "x", "acceptance": "- g_s.a 为 2.5\n- 不使能"}).json()["id"]
        c.post(f"/api/requirements/{rid}/implement", json={})
        assert wait_status(c, rid, {"review", "failed"})["status"] == "review"

        # 批准 → 自动开始测试
        assert c.post(f"/api/requirements/{rid}/approve").json()["status"] == "testing"

        # mock 测试 agent 会请求写 g_enable（功率级）→ 等人工确认
        cid = None
        for _ in range(200):
            pend = c.get("/api/confirms").json()
            if pend:
                cid = pend[0]["id"]
                assert pend[0]["target"] == "g_enable"
                break
            time.sleep(0.1)
        assert cid, "没有出现确认单"
        assert c.post(f"/api/confirms/{cid}/decide", json={"approve": True, "note": "ok"}).json()["status"] == "approved"

        # mock 报告是 inconclusive → 留在测试中，等人工判定
        for _ in range(300):
            runs = c.get("/api/runs", params={"requirement_id": rid}).json()
            if runs[0]["status"] in ("succeeded", "failed"):
                break
            time.sleep(0.1)
        assert c.get(f"/api/requirements/{rid}").json()["status"] == "testing"
        reps = c.get("/api/reports", params={"requirement_id": rid}).json()
        assert reps[0]["verdict"] == "inconclusive" and len(reps[0]["items"]) == 2 and reps[0]["hw_backend"] == "sim"

        runs = c.get("/api/runs", params={"requirement_id": rid}).json()
        test_run = next(r for r in runs if r["kind"] == "test")
        ev = c.get(f"/api/runs/{test_run['id']}/events").json()["events"]
        types = [e["type"] for e in ev]
        assert "confirm" in types and "report" in types and "safe_state" in types
        safe = next(e for e in ev if e["type"] == "safe_state")
        assert "g_enable = 0" in safe["text"]

        # 手动读变量：模拟覆盖生效、安全状态已写回
        vals = c.post(f"/api/projects/{pid}/hw/read", json={"names": ["g_s", "g_enable"]}).json()
        assert vals["g_s.a"] == 2.5 and vals["g_s.b"] == 7 and vals["g_enable"] == 0
        assert c.get(f"/api/projects/{pid}/hw").json()["owner"] == ""

        # 重新测试，这次拒绝 → 写入被拒，报告仍提交
        c.post(f"/api/requirements/{rid}/test")
        for _ in range(200):
            pend = c.get("/api/confirms").json()
            if pend:
                c.post(f"/api/confirms/{pend[0]['id']}/decide", json={"approve": False, "note": "不行"})
                break
            time.sleep(0.1)
        for _ in range(300):
            runs = c.get("/api/runs", params={"requirement_id": rid}).json()
            if runs[0]["kind"] == "test" and runs[0]["status"] in ("succeeded", "failed"):
                break
            time.sleep(0.1)
        assert len(c.get("/api/reports", params={"requirement_id": rid}).json()) == 2
        assert c.get("/api/overview").json()["pending_confirms"] == 0

        # 人工判定通过 → 待发布
        r = c.post(f"/api/requirements/{rid}/verdict", json={"passed": True, "note": "示波器确认"})
        assert r.json()["status"] == "ready"
        assert c.get("/api/reports", params={"requirement_id": rid}).json()[0]["hw_backend"] == "manual"
