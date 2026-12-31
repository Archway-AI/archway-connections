# syntax=docker/dockerfile:1.7
FROM node:24-bookworm-slim

LABEL org.opencontainers.image.title="Archway Connections API" \
      org.opencontainers.image.description="Archway Connections event router, CDP, and server API" \
      org.opencontainers.image.source="https://github.com/Archway-AI/archway-connections" \
      org.opencontainers.image.vendor="Archway AI" \
      org.opencontainers.image.licenses="Apache-2.0"

ENV NODE_ENV=production
WORKDIR /app

RUN corepack enable && chown node:node /app

COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY --chown=node:node packages/spec/package.json packages/spec/package.json
COPY --chown=node:node packages/sdk/package.json packages/sdk/package.json
COPY --chown=node:node packages/destinations/package.json packages/destinations/package.json
COPY --chown=node:node packages/node/package.json packages/node/package.json
COPY --chown=node:node packages/mcp/package.json packages/mcp/package.json
COPY --chown=node:node packages/cdp/package.json packages/cdp/package.json
COPY --chown=node:node packages/links/package.json packages/links/package.json
COPY --chown=node:node packages/studio/package.json packages/studio/package.json
COPY --chown=node:node packages/web/package.json packages/web/package.json
COPY --chown=node:node packages/server/package.json packages/server/package.json
COPY --chown=node:node apps/studio/package.json apps/studio/package.json

RUN --mount=type=cache,id=connections-pnpm-store,target=/pnpm/store \
  pnpm install --frozen-lockfile --prod=false --store-dir=/pnpm/store

COPY --chown=node:node packages packages
COPY --chown=node:node clickhouse clickhouse
COPY --chown=node:node scripts scripts
COPY --chown=node:node deploy/single-host/setup-app-role.sql deploy/single-host/setup-app-role.sql

USER node

EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/healthz', { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "packages/server/src/main.ts"]
