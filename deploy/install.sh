#!/usr/bin/env bash
set -euo pipefail

DOCKYARD_HOME="${DOCKYARD_HOME:-$HOME/dockyard}"
DOCKYARD_HTTP_PORT="${DOCKYARD_HTTP_PORT:-8080}"
COMPOSE_URL="${DOCKYARD_COMPOSE_URL:-https://raw.githubusercontent.com/milankablar/dockyard/main/deploy/compose.yaml}"

echo "============================================================"
echo "  Dockyard Installer (Linux / macOS)"
echo "============================================================"

if ! command -v docker >/dev/null 2>&1; then
  echo "Error: Docker is not installed. Install Docker Engine or Docker Desktop first." >&2
  exit 1
fi

if ! docker compose version >/dev/null 2>&1; then
  echo "Error: Docker Compose v2 ('docker compose') is required." >&2
  exit 1
fi

mkdir -p "${DOCKYARD_HOME}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "${SCRIPT_DIR}/compose.yaml" ]; then
  cp "${SCRIPT_DIR}/compose.yaml" "${DOCKYARD_HOME}/compose.yaml"
else
  echo "Downloading compose.yaml into ${DOCKYARD_HOME}..."
  curl -fsSL "${COMPOSE_URL}" -o "${DOCKYARD_HOME}/compose.yaml"
fi

cd "${DOCKYARD_HOME}"

echo "Pulling Dockyard images..."
DOCKYARD_HTTP_PORT="${DOCKYARD_HTTP_PORT}" docker compose pull

echo "Starting Dockyard control plane..."
DOCKYARD_HTTP_PORT="${DOCKYARD_HTTP_PORT}" docker compose up -d

echo "Waiting for Dockyard /healthz..."
HEALTHY=0
for _ in $(seq 1 30); do
  if curl -fsS -H "Host: hq.localhost" "http://127.0.0.1:${DOCKYARD_HTTP_PORT}/healthz" >/dev/null 2>&1; then
    HEALTHY=1
    break
  fi
  sleep 1
done

if [ "${HEALTHY}" -ne 1 ]; then
  echo "Warning: Dockyard did not respond on http://127.0.0.1:${DOCKYARD_HTTP_PORT}/healthz within 30s." >&2
  docker compose logs --tail=50
  exit 1
fi

echo ""
echo "Dockyard is up and healthy!"
docker compose exec -T dockyard bun run /app/server.js --setup-token || true
echo ""
echo "Manage Dockyard from: ${DOCKYARD_HOME}"
echo "  View logs:    cd \"${DOCKYARD_HOME}\" && docker compose logs -f"
echo "  Refresh link: docker exec dockyard bun run /app/server.js --setup-token"
