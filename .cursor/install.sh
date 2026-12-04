#!/usr/bin/env bash
# Idempotent dependency install for a Cursor cloud agent.
# Packages and the venv belong here; Postgres and Redis are started by start.sh.
set -euo pipefail

cd "$(dirname "$0")/.."

# npm scripts call `python`. Ubuntu images ship python3 only.
if ! command -v python >/dev/null 2>&1; then
  target="$(command -v python3.12 || command -v python3)"
  sudo ln -sf "$target" /usr/local/bin/python
fi

# Native Postgres 16 and Redis 7 are the fallback when the VM has no Docker
# daemon. Installing them here keeps apt out of start. A VM that uses Docker
# instead simply never starts these services. python3-venv is what
# `python -m venv` needs on Ubuntu; without it the API install cannot start.
if ! command -v psql >/dev/null 2>&1 || ! command -v redis-server >/dev/null 2>&1 \
  || ! dpkg -s python3.12-venv >/dev/null 2>&1; then
  sudo apt-get update
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y \
    postgresql-16 postgresql-client-16 redis-server python3.12-venv
fi

npm ci --no-audit --no-fund
npm run api:install
