#!/usr/bin/env sh
set -eu

if ! command -v docker >/dev/null 2>&1; then
  echo "Docker is required. Install Docker Engine or Docker Desktop first." >&2
  exit 1
fi

DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
echo "Starting Dockyard..."
docker compose -f "$DIR/compose.yaml" up -d --build

echo ""
echo "Dockyard HQ is running at: http://hq.localhost:${DOCKYARD_HTTP_PORT:-8080}"
echo "(or http://127.0.0.1:${DOCKYARD_HTTP_PORT:-8080})"
