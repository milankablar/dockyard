FROM oven/bun:1-slim AS builder
WORKDIR /src

COPY package.json bun.lock* ./
RUN bun install

COPY . .
RUN bun run build

FROM caddy:2-alpine

RUN adduser -D -u 10001 appuser \
  && mkdir -p /srv /config/caddy /data/caddy \
  && chown -R appuser:appuser /srv /config/caddy /data/caddy

COPY Caddyfile /etc/caddy/Caddyfile
COPY --from=builder --chown=appuser:appuser /src/dist /srv

ARG SOURCE_COMMIT=dev
ENV DOCKYARD_COMMIT=${SOURCE_COMMIT}

USER appuser
EXPOSE 8080

HEALTHCHECK CMD wget -qO- http://127.0.0.1:8080/healthz || exit 1
CMD ["caddy", "run", "--config", "/etc/caddy/Caddyfile", "--adapter", "caddyfile"]
