#!/usr/bin/env bash
set -euo pipefail

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
cd "$ROOT"
[ -x .venv/bin/uvicorn ] || { printf '%s\n' 'Falta el entorno Python: ejecute ./install.sh'; exit 1; }
mkdir -p logs

if [ -f logs/backend.pid ] && kill -0 "$(cat logs/backend.pid)" 2>/dev/null; then
  printf '%s\n' 'El backend ya esta iniciado.'
else
  set -a
  . ./.env
  set +a
  .venv/bin/uvicorn backend.main:app --host 0.0.0.0 --port "${PORT:-8000}" > logs/backend.log 2>&1 &
  printf '%s' "$!" > logs/backend.pid
fi

if [ -f logs/frontend.pid ] && kill -0 "$(cat logs/frontend.pid)" 2>/dev/null; then
  printf '%s\n' 'El frontend ya esta iniciado.'
else
  python3 -m http.server 3000 --bind 127.0.0.1 > logs/frontend.log 2>&1 &
  printf '%s' "$!" > logs/frontend.pid
fi

printf '%s\n' 'Dashboard local: http://localhost:3000'
printf '%s\n' "API local: http://localhost:${PORT:-8000}/health"
