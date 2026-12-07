# PyInstaller 打包配置：生成「文件夹」形式的免安装版（不做单文件：单文件要解压到临时目录运行，不少电脑的安全策略会禁止）。
# 用法见 packaging/README.md。在 backend 目录下运行：uv run --group package pyinstaller ../packaging/workbench.spec
import os
import sys
from pathlib import Path

from PyInstaller.utils.hooks import collect_data_files, collect_submodules, copy_metadata

ROOT = Path(SPECPATH).resolve().parent          # 仓库根目录
BACKEND = ROOT / "backend"
DIST_WEB = ROOT / "frontend" / "dist"
if not (DIST_WEB / "index.html").is_file():
    raise SystemExit("先构建前端：cd frontend && npm ci && npm run build")

hidden = []
hidden += collect_submodules("app")
hidden += collect_submodules("uvicorn")
hidden += collect_submodules("can.interfaces")     # python-can 的各种 CAN 卡接口（按 entry point 加载）
hidden += collect_submodules("canopen")
hidden += collect_submodules("serial")         # 含 serial.urlhandler（loop:// rfc2217:// socket://）
hidden += collect_submodules("pylink")
hidden += ["multipart", "python_multipart"]

datas = [(str(DIST_WEB), "frontend_dist")]
VERSION_FILE = ROOT / "packaging" / "build" / "version.txt"   # 打包脚本写入（git describe）
if VERSION_FILE.is_file():
    datas.append((str(VERSION_FILE), "."))
datas += collect_data_files("claude_agent_sdk")     # 含 _bundled/claude(.exe)：agent 运行程序
datas += collect_data_files("canopen")
for dist in ("python-can", "canopen", "claude-agent-sdk", "pylink-square", "fastapi", "uvicorn", "sqlmodel", "pyserial"):
    datas += copy_metadata(dist)

# ZLG 插件只在 Windows 上装（可选）
try:
    import zlgcan  # noqa: F401
    hidden += collect_submodules("zlgcan")
    datas += collect_data_files("zlgcan")
    datas += copy_metadata("zlgcan")
except Exception:
    pass

a = Analysis(
    [str(BACKEND / "launcher.py")],
    pathex=[str(BACKEND)],
    hiddenimports=hidden,
    datas=datas,
    excludes=["tkinter", "matplotlib", "numpy.tests", "pytest", "IPython"],
    noarchive=False,
)
pyz = PYZ(a.pure)
exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="workbench",
    console=True,                 # 保留控制台窗口：显示地址，关闭即退出
    icon=str(ROOT / "packaging" / "workbench.ico") if (ROOT / "packaging" / "workbench.ico").is_file() else None,
    upx=False,
)
coll = COLLECT(exe, a.binaries, a.datas, name="workbench", upx=False)
