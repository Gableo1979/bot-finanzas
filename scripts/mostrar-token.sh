#!/usr/bin/env bash
set -euo pipefail

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
token="$(grep '^BACKEND_AUTH_TOKEN=' "$ROOT/.env" | cut -d= -f2-)"

if [ -z "$token" ]; then
  printf '%s\n' 'No se encontro el token administrativo.'
  read -r -p 'Presiona Enter para cerrar.'
  exit 1
fi

printf '%s\n\n' "$token"
read -r -p 'Copia este token en el panel web y presiona Enter para cerrar.'
