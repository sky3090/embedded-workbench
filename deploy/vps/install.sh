#!/usr/bin/env bash
# 在 VPS（Debian 13）上以 root 运行：bash deploy/vps/install.sh
# 可以重复运行：用于首次安装和升级。不会覆盖 /etc/wb-sync.env 和 /var/lib/wb-sync 里的数据。
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SRC="$(cd "$HERE/../../sync_server" && pwd)"
APP=/opt/wb-sync
DATA=/var/lib/wb-sync

[ "$(id -u)" = 0 ] || { echo "要用 root 运行"; exit 1; }
[ -f "$SRC/wb_sync/app.py" ] || { echo "找不到 $SRC/wb_sync"; exit 1; }

echo "== 依赖"
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3 python3-venv curl >/dev/null

echo "== 用户和目录"
id wbsync >/dev/null 2>&1 || useradd --system --home-dir "$DATA" --shell /usr/sbin/nologin wbsync
install -d -o root -g root -m 755 "$APP"
install -d -o wbsync -g wbsync -m 750 "$DATA" "$DATA/backups" "$DATA/tokens"
install -d -o wbsync -g wbsync -m 755 "$DATA/downloads"

echo "== 程序"
rm -rf "$APP/wb_sync"
cp -a "$SRC/wb_sync" "$SRC/requirements.txt" "$APP/"
find "$APP/wb_sync" -name __pycache__ -prune -exec rm -rf {} +
chown -R root:root "$APP/wb_sync" "$APP/requirements.txt"
[ -x "$APP/venv/bin/python" ] || python3 -m venv "$APP/venv"
"$APP/venv/bin/pip" install -q --disable-pip-version-check -r "$APP/requirements.txt"

echo "== 配置和服务"
[ -f /etc/wb-sync.env ] || install -m 644 "$HERE/wb-sync.env" /etc/wb-sync.env
install -m 755 "$HERE/wb-sync-cli" /usr/local/bin/wb-sync
install -m 644 "$HERE/wb-sync.service" "$HERE/wb-sync-backup.service" "$HERE/wb-sync-backup.timer" /etc/systemd/system/
systemctl daemon-reload
systemctl enable -q --now wb-sync.service wb-sync-backup.timer
systemctl restart wb-sync.service

echo "== 检查"
. /etc/wb-sync.env
for _ in $(seq 1 20); do
  curl -fsS "http://127.0.0.1:${WB_SYNC_PORT}/healthz" >/dev/null 2>&1 && break
  sleep 0.5
done
curl -fsS "http://127.0.0.1:${WB_SYNC_PORT}/healthz" && echo
ss -ltnp | grep ":${WB_SYNC_PORT} " || true
echo "完成。接下来按 DEPLOY.md 在 Cloudflare Tunnel 上配你的子域名，再生成设备令牌。"
