"""免安装版入口：双击 workbench.exe 运行。

- 工作台已经在运行（端口上能访问到工作台）：直接打开浏览器，然后退出
- 否则从 8000 开始找一个空闲端口启动后端（只监听 127.0.0.1），启动好后打开浏览器
- 数据（数据库、日志、设置）在 exe 旁边的 data 目录；配置文件 workbench.env 也放 exe 旁边（可选）
- 关闭这个窗口即退出工作台

参数：--port N  指定端口；--no-browser  不自动打开浏览器；--smoke  自检后退出（打包流水线用）
"""
from __future__ import annotations

import argparse
import json
import logging
import logging.handlers
import os
import socket
import sys
import threading
import time
import urllib.request
import webbrowser
from pathlib import Path

BASE = Path(sys.executable).resolve().parent if getattr(sys, "frozen", False) else Path(__file__).resolve().parent.parent


def _is_workbench(port: int) -> bool:
    try:
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/api/auth/check", timeout=1.5) as r:
            return "token_required" in json.loads(r.read())
    except Exception:  # noqa: BLE001
        return False


def _free(port: int) -> bool:
    with socket.socket() as s:
        try:
            s.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


def _wait_up(port: int, timeout: float = 60) -> bool:
    t0 = time.time()
    while time.time() - t0 < timeout:
        if _is_workbench(port):
            return True
        time.sleep(0.3)
    return False


def _smoke(port: int) -> int:
    """打包后自检：网页、环境检测、项目列表都能访问。"""
    ok = True
    for path, check in (("/", lambda b: b"<div id=\"root\">" in b or b"id=\"root\"" in b),
                        ("/api/env", lambda b: b"\"checks\"" in b),
                        ("/api/projects", lambda b: b.startswith(b"["))):
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{port}{path}", timeout=60) as r:
                body = r.read()
            good = r.status == 200 and check(body)
        except Exception as e:  # noqa: BLE001
            good, body = False, str(e).encode()
        print(f"[smoke] {path}: {'OK' if good else 'FAIL ' + body[:200].decode('utf-8', 'replace')}", flush=True)
        ok &= good
    from app.services import envcheck

    cli = envcheck.claude_cli()
    print(f"[smoke] Agent 运行程序: {cli['status']} {cli.get('path', '')}", flush=True)
    ok &= cli["status"] == "ok"
    return 0 if ok else 1


def main() -> int:
    ap = argparse.ArgumentParser(prog="workbench")
    ap.add_argument("--port", type=int, default=int(os.environ.get("WB_PORT") or 8000))
    ap.add_argument("--no-browser", action="store_true")
    ap.add_argument("--smoke", action="store_true")
    args = ap.parse_args()

    os.environ.setdefault("WB_DATA_DIR", str(BASE / "data"))
    data = Path(os.environ["WB_DATA_DIR"])
    (data / "logs").mkdir(parents=True, exist_ok=True)

    if not args.smoke and _is_workbench(args.port):
        print(f"工作台已经在运行：http://127.0.0.1:{args.port}", flush=True)
        if not args.no_browser:
            webbrowser.open(f"http://127.0.0.1:{args.port}")
        return 0
    port = args.port
    while not _free(port):
        port += 1
        if port > args.port + 20:
            print("找不到空闲端口", flush=True)
            return 1

    # 日志：控制台 + data/logs/workbench.log（按大小滚动，出问题时把这个文件发给维护者）
    fh = logging.handlers.RotatingFileHandler(data / "logs" / "workbench.log", maxBytes=5 << 20, backupCount=3, encoding="utf-8")
    fh.setFormatter(logging.Formatter("%(asctime)s %(levelname)s %(name)s: %(message)s"))
    logging.getLogger().addHandler(fh)
    logging.getLogger().setLevel(logging.INFO)

    import uvicorn

    from app.main import app

    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning", access_log=False))
    url = f"http://127.0.0.1:{port}"

    def after_start() -> None:
        if not _wait_up(port):
            print("后端没有在 60 秒内启动，看 data/logs/workbench.log", flush=True)
            if args.smoke:
                os._exit(1)
            return
        if args.smoke:
            code = _smoke(port)
            server.should_exit = True
            time.sleep(1)
            os._exit(code)
        print("=" * 56, flush=True)
        print(f" 工作台已启动：{url}", flush=True)
        print(f" 数据目录：{data}", flush=True)
        print(" 关闭这个窗口即退出工作台", flush=True)
        print("=" * 56, flush=True)
        if not args.no_browser:
            webbrowser.open(url)

    threading.Thread(target=after_start, daemon=True).start()
    server.run()
    return 0


if __name__ == "__main__":
    # Windows 控制台按 UTF-8 输出中文
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
        except Exception:  # noqa: BLE001
            pass
    if sys.platform == "win32":
        os.system("chcp 65001 >nul")
    sys.exit(main())
