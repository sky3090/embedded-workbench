"""命令行：

  python -m wb_sync serve                 启动服务（地址 / 端口 / 数据目录见环境变量）
  python -m wb_sync token add <设备名> [--out 文件]   生成设备令牌（只显示 / 写入这一次，服务器只存哈希）
  python -m wb_sync token list            列出设备（不显示令牌）
  python -m wb_sync token revoke <设备名>  吊销
  python -m wb_sync backup [--keep 30]    在线备份到 <数据目录>/backups
  python -m wb_sync stats                 数据统计

环境变量：
  WB_SYNC_DATA      数据目录（默认 /var/lib/wb-sync）
  WB_SYNC_HOST      监听地址（默认 127.0.0.1，只让本机的 cloudflared 访问）
  WB_SYNC_PORT      端口（默认 8710）
  WB_SYNC_TRUST_CF  1：按 CF-Connecting-IP 记录客户端 IP（经过 Cloudflare Tunnel 时，默认 1）
"""
from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path


def main() -> int:
    data = Path(os.environ.get("WB_SYNC_DATA", "/var/lib/wb-sync"))
    ap = argparse.ArgumentParser(prog="wb_sync")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("serve")
    t = sub.add_parser("token")
    tsub = t.add_subparsers(dest="op", required=True)
    ta = tsub.add_parser("add")
    ta.add_argument("name")
    ta.add_argument("--out", help="把令牌写到这个文件（权限 600），不在终端显示")
    tsub.add_parser("list")
    tsub.add_parser("revoke").add_argument("name")
    b = sub.add_parser("backup")
    b.add_argument("--keep", type=int, default=30)
    sub.add_parser("stats")
    args = ap.parse_args()

    if args.cmd == "serve":
        import uvicorn

        from .app import create_app

        app = create_app(data, trust_cf=os.environ.get("WB_SYNC_TRUST_CF", "1") == "1")
        uvicorn.run(app, host=os.environ.get("WB_SYNC_HOST", "127.0.0.1"), port=int(os.environ.get("WB_SYNC_PORT", "8710")),
                    log_level="info", proxy_headers=False, server_header=False)
        return 0

    from .store import Store

    store = Store(data)
    if args.cmd == "token":
        if args.op == "add":
            if any(x["name"] == args.name for x in store.list_tokens()):
                print(f"设备 {args.name} 已存在（换个名字，或先 revoke）", file=sys.stderr)
                return 1
            tok = store.add_token(args.name)
            if args.out:
                out = Path(args.out)
                out.parent.mkdir(parents=True, exist_ok=True)
                fd = os.open(out, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
                with os.fdopen(fd, "w") as f:
                    f.write(tok + "\n")
                print(f"已生成设备 {args.name} 的令牌，写在 {out}（权限 600）")
            else:
                # 只打印到终端，不写日志；把它通过安全渠道交给设备的使用者
                print(tok)
            return 0
        if args.op == "list":
            print(json.dumps(store.list_tokens(), ensure_ascii=False, indent=1))
            return 0
        if args.op == "revoke":
            ok = store.revoke_token(args.name)
            print("已吊销" if ok else "没有这个设备")
            return 0 if ok else 1
    if args.cmd == "backup":
        print(store.backup(data / "backups", keep=args.keep))
        return 0
    if args.cmd == "stats":
        print(json.dumps(store.stats(), ensure_ascii=False, indent=1))
        return 0
    return 1


if __name__ == "__main__":
    sys.exit(main())
