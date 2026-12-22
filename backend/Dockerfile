FROM node:22-alpine AS deps
RUN corepack enable
WORKDIR /app

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/sdk/package.json packages/sdk/package.json
COPY backend/package.json backend/package.json
COPY indexer/package.json indexer/package.json
COPY web/package.json web/package.json
RUN pnpm install --frozen-lockfile

FROM deps AS builder
COPY packages/sdk packages/sdk
COPY backend backend
RUN pnpm --filter @veritag/sdk build && pnpm --filter @veritag/backend build

FROM node:22-alpine AS runner
RUN apk upgrade --no-cache && apk add --no-cache curl
WORKDIR /app
ENV NODE_ENV=production

COPY --from=builder --chown=node:node /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages/sdk/package.json ./packages/sdk/package.json
COPY --from=builder --chown=node:node /app/packages/sdk/dist ./packages/sdk/dist
COPY --from=builder --chown=node:node /app/packages/sdk/node_modules ./packages/sdk/node_modules
COPY --from=builder --chown=node:node /app/backend/package.json ./backend/package.json
COPY --from=builder --chown=node:node /app/backend/dist ./backend/dist
COPY --from=builder --chown=node:node /app/backend/node_modules ./backend/node_modules

USER node
EXPOSE 4000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -sf http://localhost:4000/health || exit 1

CMD ["node", "backend/dist/index.js"]
