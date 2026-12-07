#!/usr/bin/env bash
# Mac / Linux 启动：构建前端并启动后端
set -euo pipefail
cd "$(dirname "$0")"
HOST="${WB_HOST:-127.0.0.1}"
PORT="${WB_PORT:-8000}"

(cd frontend && npm install --no-audit --no-fund && npm run build)
cd backend && uv sync && exec uv run uvicorn app.main:app --host "$HOST" --port "$PORT"
