#!/usr/bin/env bash
# Bring up Postgres 16 and Redis 7, then migrate.
# Docker Compose when a daemon is up (the CI path). Otherwise the native
# packages install.sh placed on the image. Safe to run again.
set -euo pipefail

cd "$(dirname "$0")/.."

export DATABASE_URL="postgresql+asyncpg://agentworld_app:app@localhost:5432/agentworld"
export MIGRATION_DATABASE_URL="postgresql+asyncpg://agentworld:dev@localhost:5432/agentworld"
export REDIS_URL="redis://localhost:6379/0"

# Login shells (bash -l, which is how install and start run) source this.
# The dev passwords are the ones already in infra/compose and .env.example.
sudo tee /etc/profile.d/agentworld.sh >/dev/null <<EOF
export DATABASE_URL="${DATABASE_URL}"
export MIGRATION_DATABASE_URL="${MIGRATION_DATABASE_URL}"
export REDIS_URL="${REDIS_URL}"
EOF
sudo chmod 644 /etc/profile.d/agentworld.sh

# Settings reads ../../.env when pytest's cwd is apps/api, so a shell that
# did not source profile.d still points the suite at this database.
if [ ! -f .env ]; then
  cp .env.example .env
fi

docker_ok() {
  command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1
}

wait_for() {
  local label="$1"
  shift
  local i
  for i in $(seq 1 60); do
    if "$@"; then
      return 0
    fi
    sleep 1
  done
  echo "agentworld start: ${label} was not ready after 60s" >&2
  return 1
}

if docker_ok; then
  docker compose -f infra/compose/docker-compose.yml up -d --wait postgres redis
else
  sudo service postgresql start
  sudo service redis-server start
  wait_for postgres pg_isready -q -h localhost -p 5432
  wait_for redis redis-cli ping

  # The Compose image creates the superuser via POSTGRES_USER and applies
  # 01-app-role.sql on first init. Native packages do neither.
  sudo -u postgres psql -v ON_ERROR_STOP=1 <<'SQL'
SELECT 'CREATE ROLE agentworld LOGIN SUPERUSER PASSWORD ''dev'''
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'agentworld')
\gexec
SELECT 'CREATE DATABASE agentworld OWNER agentworld'
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = 'agentworld')
\gexec
SQL
  app_role="$(sudo -u postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname = 'agentworld_app'")"
  if ! printf '%s' "$app_role" | grep -q 1; then
    sudo -u postgres psql -d agentworld -v ON_ERROR_STOP=1 \
      -f infra/compose/postgres-init/01-app-role.sql
  fi
fi

if [ ! -x apps/api/.venv/bin/python ]; then
  echo "agentworld start: apps/api/.venv is missing; run bash .cursor/install.sh" >&2
  exit 1
fi

npm run api:migrate
