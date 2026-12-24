FROM docker:27-cli AS docker-cli

FROM --platform=$BUILDPLATFORM oven/bun:1-slim AS builder
WORKDIR /src

COPY package.json bun.lock tsconfig.base.json tsconfig.json ./
COPY packages/core/package.json packages/core/package.json
COPY packages/engine/package.json packages/engine/package.json
COPY packages/hq/package.json packages/hq/package.json
COPY packages/cli/package.json packages/cli/package.json

RUN bun install --frozen-lockfile

COPY packages ./packages

RUN bun run build:hq \
  && bun build packages/engine/src/server/index.ts \
    --outfile /src/dist/server.js \
    --target bun \
    --minify

FROM oven/bun:1-slim AS runtime
ARG SOURCE_COMMIT=dev

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    git \
    restic \
  && rm -rf /var/lib/apt/lists/*

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx

WORKDIR /app

COPY --from=builder /src/dist/server.js /app/server.js
COPY --from=builder /src/packages/hq/dist /app/hq
COPY starters /app/starters
COPY guides /app/guides

RUN mkdir -p /data /keys /run/caddy /var/log/caddy \
  && printf '#!/bin/sh\nexec bun run /app/server.js "$@"\n' > /usr/local/bin/dockyard \
  && chmod +x /usr/local/bin/dockyard

ENV NODE_ENV=production \
  PORT=3000 \
  DOCKYARD_HOST=0.0.0.0 \
  DOCKYARD_COMMIT=${SOURCE_COMMIT} \
  DOCKYARD_DATA_DIR=/data \
  DOCKYARD_KEYS_DIR=/keys \
  DOCKYARD_HQ_DIST_DIR=/app/hq \
  DOCKYARD_STARTERS_DIR=/app/starters \
  DOCKYARD_GUIDES_DIR=/app/guides \
  DOCKYARD_CADDY_ADMIN_SOCKET=unix//run/caddy/admin.sock \
  DOCKYARD_CADDY_ACCESS_LOG=/var/log/caddy/access.log

EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD curl -fsS http://127.0.0.1:3000/healthz || exit 1

CMD ["dockyard"]
