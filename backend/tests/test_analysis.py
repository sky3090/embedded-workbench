"""数据分析：J-Scope 解码、变量监视（模拟后端）、内存布局 / 地址反查 / 构建对比、实验记录。"""
import struct
import subprocess
import time

import pytest
from fastapi.testclient import TestClient

from app.analysis.jscope import JScopeDecoder, JScopeFormat
from app.main import app
from test_hw import GCC, make_repo

SRC = r"""
typedef struct { float a; unsigned int b; short arr[3]; } Stat;
volatile Stat g_s = { 1.5f, 7u, {1, -2, 3} };
volatile int g_enable = 0;
volatile unsigned char big[BIG];
__attribute__((section(".slow"), noinline)) int slow_work(int x) { return x * 3 + 1; }
__attribute__((noinline)) int loop_fast(int x) { return slow_work(x) + 2; }
volatile unsigned int pc_trace[4] = { (unsigned int)&slow_work + 6, (unsigned int)&loop_fast, (unsigned int)&slow_work, 0 };
int main(void) { for (;;) { g_enable = loop_fast(g_enable); } }
void _start(void) { main(); }
"""

CFG = "#define CFG_MODE 2\n#define CFG_FAST   1U  // 注释\n#define OTHER 5\n"


def build(repo, big=16):
    (repo / "src" / "main.c").write_text(SRC)
    (repo / "src" / "cfg.h").write_text(CFG)
    subprocess.run(
        f'mkdir -p build && "{GCC}" -g -O1 -nostdlib -mcpu=cortex-m4 -mthumb -DBIG={big} '
        "-Wl,-Ttext=0x08000000 -Wl,-Tdata=0x20000000 -Wl,--section-start=.slow=0x08010000 src/main.c -o build/fw.elf",
        shell=True, cwd=repo, check=True)


def test_jscope_decoder():
    fmt = JScopeFormat("JScope_t4i2u1f4")
    assert fmt.frame == 11 and fmt.value_count == 3 and fmt.ts_index == 0
    dec = JScopeDecoder(fmt)
    f1 = struct.pack("<IhBf", 0xFFFFFF00, -5, 200, 1.5)
    f2 = struct.pack("<IhBf", 0x00000010, 7, 1, -2.0)   # 时间戳回绕
    assert dec.feed(f1[:4]) == []                       # 半帧留着
    out = dec.feed(f1[4:] + f2[:3])
    assert out == [(0xFFFFFF00, [-5.0, 200.0, 1.5])]
    out = dec.feed(f2[3:])
    assert out[0][0] == (1 << 32) + 0x10 and out[0][1] == [7.0, 1.0, -2.0]
    with pytest.raises(ValueError):
        JScopeFormat("JScope_x9")


pytestmark = pytest.mark.skipif(GCC is None, reason="没有 arm-none-eabi-gcc")


def wait_points(c, pid, key, n, timeout=5.0):
    t0 = time.time()
    seen = None
    while time.time() - t0 < timeout:
        r = c.get(f"/api/analysis/{pid}/watch/data").json()
        seen = r["streams"].get(key)
        if seen and len(seen["t"]) >= n:
            return seen
        time.sleep(0.05)
    raise AssertionError(f"{key} 点数不够：{seen and len(seen['t'])} {r}")


def test_watch_sim():
    repo = make_repo()
    build(repo)
    with TestClient(app) as c:
        pid = c.post("/api/projects", json={
            "name": "watch", "local_path": str(repo), "artifact_path": "build/fw.elf", "hw_backend": "sim",
            "hw_sim_overrides": "g_s.a = 2*t\ng_s.b = 1 +* 2", "hw_power_vars": "g_enable"}).json()["id"]
        ex = c.get(f"/api/analysis/{pid}/expand", params={"path": "g_s"}).json()
        assert [x["path"] for x in ex] == ["g_s.a", "g_s.b", "g_s.arr[0]", "g_s.arr[1]", "g_s.arr[2]"]
        assert c.post(f"/api/analysis/{pid}/watch", json={"vars": ["g_s.nope"]}).status_code == 422
        st = c.post(f"/api/analysis/{pid}/watch", json={"vars": ["g_s", "g_enable"], "interval_ms": 10}).json()
        assert st["state"] == "running" and len(st["leaves"]) == 6
        mem = wait_points(c, pid, "mem", 10)
        names = mem["names"]
        a = mem["cols"][names.index("g_s.a")]
        assert a[-1] > a[0] >= 0                        # 模拟覆盖：随时间增长
        assert set(mem["cols"][names.index("g_s.arr[1]")]) == {-2}
        st = c.get(f"/api/analysis/{pid}/watch").json()
        assert st["state"] == "running" and "g_s.b" in st["var_errors"]   # 一条覆盖写错只影响它自己
        assert set(mem["cols"][names.index("g_s.b")]) == {None}
        # 增量拉取
        r = c.get(f"/api/analysis/{pid}/watch/data", params={"mem": mem["seq"]}).json()
        assert all(t > mem["t"][-1] for t in r["streams"]["mem"]["t"])
        # 写入：功率级变量要确认
        w = c.post(f"/api/analysis/{pid}/watch/write", json={"path": "g_enable", "value": 1})
        assert w.status_code == 409 and w.json()["detail"].startswith("需要确认")
        assert c.post(f"/api/analysis/{pid}/watch/write", json={"path": "g_enable", "value": 1, "confirm": True}).json()["value"] == 1
        assert c.post(f"/api/analysis/{pid}/watch/write", json={"path": "g_s.arr[2]", "value": -9}).json()["value"] == -9
        # 记录 CSV
        rec = c.post(f"/api/analysis/{pid}/watch/record", json={"on": True, "label": "t1"}).json()["recording"]
        assert len(rec) == 1 and rec[0].endswith("_mem_t1.csv")
        time.sleep(0.3)
        assert c.delete(f"/api/analysis/watch-logs/{rec[0]}").status_code == 409
        c.post(f"/api/analysis/{pid}/watch/record", json={"on": False})
        csv = c.get(f"/api/analysis/watch-logs/{rec[0]}").text.splitlines()
        assert csv[0].startswith("t_s,g_s.a,") and len(csv) > 5 and "-9" in csv[-1]
        stats = c.get(f"/api/analysis/{pid}/watch/stats", params={"window_s": 1}).json()
        assert stats["g_enable"]["last"] == 1 and stats["g_s.a"]["max"] >= stats["g_s.a"]["min"]
        # J-Scope：模拟后端通道 1 是 t4f4f4f4
        st = c.post(f"/api/analysis/{pid}/watch", json={"vars": [], "jscope_channel": 1, "jscope_names": ["iq", "ia"]}).json()
        assert st["jscope"]["format"] == "t4f4f4f4" and st["jscope"]["names"] == ["iq", "ia", "js2"]
        js = wait_points(c, pid, "jscope", 50)
        assert len(js["cols"]) == 3 and js["t"] == sorted(js["t"])
        assert 1.4 <= js["cols"][0][-1] <= 1.6
        assert c.post(f"/api/analysis/{pid}/watch", json={"jscope_channel": 0}).status_code == 422   # 通道 0 不是 J-Scope
        c.delete(f"/api/analysis/{pid}/watch")
        assert c.get(f"/api/analysis/{pid}/watch").json() is None
        c.delete(f"/api/analysis/watch-logs/{rec[0]}")


def test_memmap_and_lookup():
    repo = make_repo()
    build(repo, big=16)
    with TestClient(app) as c:
        pid = c.post("/api/projects", json={
            "name": "mem", "local_path": str(repo), "artifact_path": "build/fw.elf", "hw_backend": "sim",
            "mem_regions": "Fast 0x08000000 0x08010000 fast\nSlow 0x08010000 +64K\nRAM 0x20000000 16K",
            "mem_hot_rules": "loop_* @ Fast\nslow_* @ Fast\nnothing_* @ Fast"}).json()["id"]
        m = c.get(f"/api/analysis/{pid}/memmap").json()
        regs = {r["name"]: r for r in m["regions"]}
        assert regs["Slow"]["size"] == 65536 and regs["Slow"]["used"] > 0 and regs["Fast"]["used"] > 0
        assert any(s["name"] == "slow_work" for s in regs["Slow"]["top_symbols"])
        assert regs["RAM"]["used"] >= 16 + 4 * 4
        hot = {h["pattern"]: h for h in m["hot"]}
        assert hot["loop_*"]["ok"] and hot["loop_*"]["matched"] == 1
        assert not hot["slow_*"]["ok"] and hot["slow_*"]["outside"][0]["region"] == "Slow"
        assert hot["nothing_*"]["matched"] == 0 and not hot["nothing_*"]["ok"]
        sha1 = m["meta"]["sha"]
        # 地址反查：直接给地址，或者读存地址的变量
        lk = c.post(f"/api/analysis/{pid}/memmap/lookup", json={"addrs": ["PC=0x08010001 和 0x20000000"]}).json()
        assert lk["rows"][0]["symbol"] == "slow_work" and lk["rows"][0]["region"] == "Slow"
        lk = c.post(f"/api/analysis/{pid}/memmap/lookup", json={"var": "pc_trace"}).json()
        assert [r["symbol"] for r in lk["rows"]] == ["slow_work", "loop_fast", "slow_work"]
        assert lk["rows"][0]["offset"] == 6 and lk["by_symbol"][0] == {"symbol": "slow_work", "region": "Slow", "file": "src/main.c", "count": 2}
        sy = c.get(f"/api/analysis/{pid}/memmap/symbols", params={"q": "big", "kind": "var"}).json()
        assert sy["rows"][0]["name"] == "big" and sy["rows"][0]["size"] == 16 and sy["rows"][0]["region"] == "RAM"
        # 重新构建（big 变大）→ 新快照，与旧的对比
        build(repo, big=1024)
        m2 = c.get(f"/api/analysis/{pid}/memmap").json()
        assert m2["meta"]["sha"] != sha1
        src = c.get(f"/api/analysis/{pid}/memmap/sources").json()
        assert {x["sha"] for x in src["snapshots"]} == {sha1, m2["meta"]["sha"]}
        d = c.get(f"/api/analysis/{pid}/memmap/diff", params={"a": sha1, "b": "current"}).json()
        assert d["changed"][0] == {"name": "big", "kind": "var", "old": 16, "new": 1024, "delta": 1008, "region": "RAM"}
        assert next(r for r in d["regions"] if r["name"] == "RAM")["delta"] >= 1008
        # 区域配置写错
        c.patch(f"/api/projects/{pid}", json={"mem_regions": "Bad 0x10"})
        assert c.get(f"/api/analysis/{pid}/memmap").status_code == 422
        assert c.delete(f"/api/analysis/{pid}/memmap/snapshots/{sha1}").json()["ok"]


def test_experiments():
    repo = make_repo()
    build(repo)
    with TestClient(app) as c:
        pid = c.post("/api/projects", json={"name": "exp", "local_path": str(repo), "artifact_path": "build/fw.elf",
                                            "exp_switches": "src/cfg.h: CFG_*\n../outside.h"}).json()["id"]
        ctx = c.get(f"/api/analysis/{pid}/experiments/context").json()
        assert ctx["switches"] == {"CFG_MODE": 2, "CFG_FAST": 1}
        fw = ctx["firmware"]
        assert fw["commit"] and fw["dirty"] is True and "src/main.c" in fw["changed"] and fw["elf"] == "fw.elf"
        assert any("不在仓库里" in n for n in ctx["notes"])
        assert c.post(f"/api/analysis/{pid}/experiments", json={"title": " "}).status_code == 422
        e = c.post(f"/api/analysis/{pid}/experiments", json={
            "title": "基线", "firmware": ctx["firmware"], "switches": ctx["switches"],
            "measurements": [{"name": "isr_latency_us", "value": 1.32, "unit": "us"}]}).json()
        assert e["switches"]["CFG_MODE"] == 2 and e["measurements"][0]["value"] == 1.32
        e2 = c.patch(f"/api/analysis/experiments/{e['id']}", json={"conclusion": "抖动 0.5 us", "tags": "jitter"}).json()
        assert e2["conclusion"] == "抖动 0.5 us" and e2["measurements"][0]["name"] == "isr_latency_us"
        assert len(c.get(f"/api/analysis/{pid}/experiments").json()) == 1
        # 删除项目时实验一起删
        assert c.delete(f"/api/projects/{pid}").status_code == 204
