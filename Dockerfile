FROM node:24-bookworm-slim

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

RUN chown -R node:node /app
USER node

EXPOSE 8787
CMD ["node", "packages/server/src/main.ts"]
