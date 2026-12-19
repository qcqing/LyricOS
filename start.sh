#!/usr/bin/env bash
set -e
cd "$(dirname "$0")"

PY_BIN="${PYTHON:-python3}"
if ! command -v "$PY_BIN" >/dev/null 2>&1; then
  echo "[错误] 未找到 python3，请先安装 Python 3.9+"
  exit 1
fi

if ! "$PY_BIN" -c "import requests" >/dev/null 2>&1; then
  echo "首次运行，正在安装依赖 requests..."
  "$PY_BIN" -m pip install -r requirements.txt
fi

exec "$PY_BIN" -u app.py "$@"
