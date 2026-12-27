FROM node:24-bookworm-slim

LABEL org.opencontainers.image.title="Archway Connections API" \
      org.opencontainers.image.description="Archway Connections event router, CDP, and server API" \
      org.opencontainers.image.source="https://github.com/Archway-AI/archway-connections" \
      org.opencontainers.image.vendor="Archway AI" \
      org.opencontainers.image.licenses="Apache-2.0"

ENV NODE_ENV=production
WORKDIR /app

RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY packages/spec/package.json packages/spec/package.json
COPY packages/sdk/package.json packages/sdk/package.json
COPY packages/destinations/package.json packages/destinations/package.json
COPY packages/node/package.json packages/node/package.json
COPY packages/mcp/package.json packages/mcp/package.json
COPY packages/cdp/package.json packages/cdp/package.json
COPY packages/links/package.json packages/links/package.json
COPY packages/studio/package.json packages/studio/package.json
COPY packages/web/package.json packages/web/package.json
COPY packages/server/package.json packages/server/package.json
COPY apps/studio/package.json apps/studio/package.json

RUN pnpm install --frozen-lockfile --prod=false

COPY packages packages
COPY clickhouse clickhouse
COPY scripts scripts
COPY deploy/single-host/setup-app-role.sql deploy/single-host/setup-app-role.sql

RUN chown -R node:node /app
USER node

EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/healthz', { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "packages/server/src/main.ts"]
