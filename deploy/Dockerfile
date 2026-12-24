FROM docker:27-cli AS docker-cli

FROM --platform=$BUILDPLATFORM oven/bun:1-slim AS builder
WORKDIR /src

COPY package.json bun.lock tsconfig.json ./
RUN bun install --frozen-lockfile

COPY src ./src
COPY web ./web
RUN bun run build

FROM oven/bun:1-slim AS runtime
ARG SOURCE_COMMIT=dev

RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates curl git \
  && rm -rf /var/lib/apt/lists/*

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker-cli /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx

WORKDIR /app
COPY --from=builder /src/dist/server.js /app/server.js
COPY --from=builder /src/dist/web /app/web
COPY starters /app/starters

RUN mkdir -p /data /keys /run/caddy

ENV NODE_ENV=production \
  PORT=3000 \
  DOCKYARD_HOST=0.0.0.0 \
  SOURCE_COMMIT=${SOURCE_COMMIT} \
  DOCKYARD_DATA_DIR=/data \
  DOCKYARD_KEYS_DIR=/keys \
  DOCKYARD_WEB_DIR=/app/web \
  DOCKYARD_CADDY_ADMIN_SOCKET=/run/caddy/admin.sock

EXPOSE 3000

HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=5 \
  CMD curl -fsS http://127.0.0.1:3000/healthz || exit 1

CMD ["bun", "run", "/app/server.js"]
