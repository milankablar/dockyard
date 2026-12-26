FROM oven/bun:1-slim AS builder
WORKDIR /src

COPY package.json bun.lock* ./
RUN bun install

COPY . .
RUN bun run build:client && bun run build:server

FROM oven/bun:1-slim AS runtime
ENV NODE_ENV=production \
  PORT=3000 \
  DOCKYARD_STATIC_DIR=/app/public

WORKDIR /app
RUN mkdir -p /data /app/public && chown -R bun:bun /data /app

COPY --from=builder --chown=bun:bun /src/dist-server /app/server
COPY --from=builder --chown=bun:bun /src/dist /app/public

ARG SOURCE_COMMIT=dev
ENV DOCKYARD_COMMIT=${SOURCE_COMMIT}

USER bun
EXPOSE 3000

HEALTHCHECK CMD bun -e "if (!(await fetch('http://127.0.0.1:3000/healthz')).ok) process.exit(1)"
CMD ["bun", "run", "/app/server/index.js"]
