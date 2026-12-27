FROM node:24-bookworm-slim AS builder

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
COPY apps/studio apps/studio

ENV NEXT_TELEMETRY_DISABLED=1
RUN pnpm --filter @archwayai/connections-studio-app build

FROM node:24-bookworm-slim AS runner

LABEL org.opencontainers.image.title="Archway Connections Studio" \
      org.opencontainers.image.description="Archway Connections Tier 1 Operator Studio" \
      org.opencontainers.image.source="https://github.com/Archway-AI/archway-connections" \
      org.opencontainers.image.vendor="Archway AI" \
      org.opencontainers.image.licenses="Apache-2.0"

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=4450
ENV HOSTNAME=0.0.0.0

WORKDIR /app

COPY --from=builder /app/apps/studio/.next/standalone ./
COPY --from=builder /app/apps/studio/.next/static ./apps/studio/.next/static

RUN chown -R node:node /app
USER node

EXPOSE 4450
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.PORT || 4450) + '/healthz', { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
CMD ["node", "apps/studio/server.js"]
