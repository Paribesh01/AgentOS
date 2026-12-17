# One Dockerfile for the whole monorepo; pick an image with --target:
#   docker build --target api     -t agentos-api .
#   docker build --target worker  -t agentos-worker .
#   docker build --target web     -t agentos-web .
#   docker build --target migrate -t agentos-migrate .
#
# The monorepo is built once (build stage). Each final image then gets only its
# own compiled output plus production dependencies, on a plain node:22-alpine.

FROM node:22-alpine AS base
RUN corepack enable
WORKDIR /app
ENV CI=true

# Package manifests only, so dependency layers stay cached until a package.json changes.
FROM base AS manifests
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY apps/api/package.json apps/api/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/db/package.json packages/db/
COPY packages/engine/package.json packages/engine/
COPY packages/runtime/package.json packages/runtime/
COPY packages/sdk/package.json packages/sdk/
COPY packages/worker/package.json packages/worker/
COPY loadtest/package.json loadtest/

# ---- Build everything once ----
FROM manifests AS build
RUN pnpm install --frozen-lockfile
COPY . .
# The dashboard is built as a standalone server (see apps/web/next.config.ts).
ENV NEXT_OUTPUT=standalone NEXT_TELEMETRY_DISABLED=1
RUN pnpm build

# ---- Production dependencies per service ----
FROM manifests AS deps-api
RUN pnpm install --frozen-lockfile --prod --filter "@agentos/api..."

FROM manifests AS deps-worker
RUN pnpm install --frozen-lockfile --prod --filter "@agentos/worker..."

# Migrations need the Prisma CLI, which is a dev dependency of @agentos/db.
FROM manifests AS deps-migrate
RUN pnpm install --frozen-lockfile --filter "@agentos/db"

# ---- Final images ----
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
LABEL org.opencontainers.image.source="https://github.com/Paribesh01/AgentOS"
LABEL org.opencontainers.image.licenses="MIT"

# Applies database migrations, then exits. Run it before api/worker on every deploy.
FROM runner AS migrate
COPY --from=deps-migrate /app /app
COPY packages/db/prisma packages/db/prisma
COPY packages/db/prisma.config.ts packages/db/
WORKDIR /app/packages/db
USER node
CMD ["./node_modules/.bin/prisma", "migrate", "deploy"]

FROM runner AS api
COPY --from=deps-api /app /app
COPY --from=build /app/packages/db/dist packages/db/dist
COPY --from=build /app/packages/engine/dist packages/engine/dist
COPY --from=build /app/packages/runtime/dist packages/runtime/dist
COPY --from=build /app/packages/sdk/dist packages/sdk/dist
COPY --from=build /app/apps/api/dist apps/api/dist
WORKDIR /app/apps/api
USER node
EXPOSE 4000
CMD ["node", "dist/main.js"]

FROM runner AS worker
COPY --from=deps-worker /app /app
COPY --from=build /app/packages/db/dist packages/db/dist
COPY --from=build /app/packages/engine/dist packages/engine/dist
COPY --from=build /app/packages/runtime/dist packages/runtime/dist
COPY --from=build /app/packages/sdk/dist packages/sdk/dist
COPY --from=build /app/packages/worker/dist packages/worker/dist
COPY --from=build /app/apps/worker/dist apps/worker/dist
WORKDIR /app/apps/worker
# The node user's home is writable, so stdio MCP servers started with npx can cache packages.
USER node
CMD ["node", "dist/main.js"]

FROM runner AS web
ENV PORT=3100 HOSTNAME=0.0.0.0 NEXT_TELEMETRY_DISABLED=1
COPY --from=build --chown=node:node /app/apps/web/.next/standalone ./
COPY --from=build --chown=node:node /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=build --chown=node:node /app/apps/web/public ./apps/web/public
USER node
EXPOSE 3100
CMD ["node", "apps/web/server.js"]
