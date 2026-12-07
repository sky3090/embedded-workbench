"""环境页：检测、在网页上指定工具路径（生效到 PATH）、AI 配置、构建缓存里找工具。"""
import os
import shutil
import stat
import sys
import tempfile
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from app import config
from app.main import app

pytestmark = pytest.mark.skipif(sys.platform == "win32", reason="假工具用 sh 脚本")


def fake_tool(d: Path, name: str, out: str) -> Path:
    d.mkdir(parents=True, exist_ok=True)
    f = d / name
    f.write_text(f"#!/bin/sh\necho '{out}'\n")
    f.chmod(f.stat().st_mode | stat.S_IXUSR)
    return f


def test_env_report_and_tool_paths():
    root = Path(tempfile.mkdtemp(prefix="wb-env-"))
    gcc = fake_tool(root / "tc" / "bin", "arm-none-eabi-gcc", "arm-none-eabi-gcc (Arm GNU Toolchain 99.1.Rel1 (Build arm-99)) 99.1.0 20990101")
    with TestClient(app) as c:
        r = c.get("/api/env").json()
        keys = {x["key"] for x in r["checks"]}
        assert {"python", "data", "git", "arm_gcc", "cmake", "ninja", "jlink_lib", "ai", "serial"} <= keys
        # 指定目录（自动找 bin 下面的可执行文件）
        t = c.put("/api/env/tools/arm_gcc", json={"path": str(root / "tc")}).json()
        assert t["status"] == "ok" and t["source"] == "已指定" and t["path"] == str(gcc)
        assert t["version"].startswith("99.1.0")
        assert shutil.which("arm-none-eabi-gcc") == str(gcc)          # 生效到本进程 PATH
        assert str(gcc.parent) in config.build_env()["PATH"].split(os.pathsep)[0]
        # 写错的路径
        bad = c.put("/api/env/tools/cmake", json={"path": str(root / "nope")})
        assert bad.status_code == 422 and "找不到文件" in bad.json()["detail"]
        assert c.put("/api/env/tools/xxx", json={"path": "/"}).status_code == 404
        # 取消指定
        c.put("/api/env/tools/arm_gcc", json={"path": ""})
        assert shutil.which("arm-none-eabi-gcc") != str(gcc)


def test_cmake_cache_candidates():
    root = Path(tempfile.mkdtemp(prefix="wb-env-"))
    ninja = fake_tool(root / "sw" / "ninja", "ninja", "1.99.0")
    (root / "repo" / "build" / "Debug").mkdir(parents=True)
    (root / "repo" / "build" / "Debug" / "CMakeCache.txt").write_text(
        f"CMAKE_MAKE_PROGRAM:FILEPATH={ninja}\nCMAKE_COMMAND:INTERNAL=/does/not/exist/cmake\n")
    with TestClient(app) as c:
        c.post("/api/projects", json={"name": "envp", "local_path": str(root / "repo"), "build_command": "cmake --build build && nosuchtool"})
        r = c.get("/api/env").json()
        nj = next(x for x in r["checks"] if x["key"] == "ninja")
        cand = [x for x in nj["candidates"] if x["path"] == str(ninja)] if nj["path"] != str(ninja) else [{"version": nj["version"]}]
        assert cand and cand[0]["version"] == "1.99.0"
        proj = next(p for p in r["projects"] if p["name"] == "envp")
        items = {i["name"]: i for i in proj["items"]}
        assert items["Git"]["status"] == "warn"                       # 不是 git 仓库
        assert items["固件产物"]["status"] == "warn"


def test_ai_settings():
    with TestClient(app) as c:
        assert c.put("/api/env/ai", json={"base_url": "ftp://x"}).status_code == 422
        a = c.put("/api/env/ai", json={"base_url": "http://127.0.0.1:9/", "api_key": "sk-test-1234", "model": "m1"}).json()
        assert a["base_url"] == "http://127.0.0.1:9" and a["api_key_tail"] == "1234" and a["model"] == "m1"
        assert config.ANTHROPIC_API_KEY == "sk-test-1234"
        t = c.post("/api/env/test/ai").json()
        assert t["ok"] is False and ("连不上" in t["message"] or "连接失败" in t["message"])
        # 只改模型，Key 不动
        assert c.put("/api/env/ai", json={"model": "m2"}).json()["api_key_tail"] == "1234"
        c.put("/api/env/ai", json={"base_url": "", "api_key": "", "model": ""})
        assert config.ANTHROPIC_API_KEY == config._ENV_AI["api_key"]
