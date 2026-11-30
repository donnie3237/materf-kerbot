# crewdesk API server image. Build from the repository root:
#   docker build -f apps/crewdesk-api/Dockerfile -t crewdesk .
# The image needs only Bun and zod, so it installs those alone instead of the whole monorepo.

FROM docker.io/oven/bun:1.4.4-alpine AS deps
WORKDIR /app
# zod is the API's only runtime dependency; keep the version in step with the root catalog.
RUN printf '{"name":"crewdesk-api","private":true,"type":"module","dependencies":{"zod":"4.6.7"}}' > package.json \
  && bun install --production --no-save

FROM docker.io/oven/bun:1.4.4-alpine
LABEL org.opencontainers.image.title="crewdesk" \
  org.opencontainers.image.description="crewdesk: REST API for OpenBot agents, tasks, queues, channels and file metadata (PostgreSQL or SQLite)" \
  org.opencontainers.image.licenses="PolyForm-Noncommercial-1.0.0"
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/package.json ./package.json
COPY apps/crewdesk-api/src ./src
COPY apps/crewdesk-api/openapi.yaml ./openapi.yaml
RUN mkdir -p /data && chown bun:bun /data
ENV NODE_ENV=production \
  HOST=0.0.0.0 \
  PORT=8787 \
  SQLITE_PATH=/data/crewdesk.db
VOLUME ["/data"]
USER bun
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT}/healthz" >/dev/null || exit 1
CMD ["bun", "src/server.ts"]
