#!/usr/bin/env bash
set -euo pipefail

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
cd "$ROOT"
mkdir -p data logs

if [ ! -f .env ]; then
  cp .env.example .env
  chmod 600 .env
fi

if [ ! -d .venv ]; then
  if ! python3 -m venv .venv; then
    curl -fsSL https://bootstrap.pypa.io/get-pip.py | python3 - --user --break-system-packages
    python3 -m pip install --user --break-system-packages virtualenv
    python3 -m virtualenv .venv
  fi
fi

.venv/bin/pip install --disable-pip-version-check -r backend/requirements.txt

if ! grep -q '^BACKEND_AUTH_TOKEN=.' .env; then
  token="$(openssl rand -hex 32)"
  perl -0pi -e "s/^BACKEND_AUTH_TOKEN=.*/BACKEND_AUTH_TOKEN=$token/m" .env
  chmod 600 .env
  printf '%s\n' 'Se genero un token administrativo local en .env.'
fi

npm install --package-lock-only --ignore-scripts
.venv/bin/python -m compileall -q backend
printf '%s\n' 'Instalacion completada. Ejecute ./start.sh.'
