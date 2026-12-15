# One image build for the whole monorepo; pick a service with --target.
#   docker build --target api -t agentos-api .
#   docker build --target worker -t agentos-worker .
#   docker build --target web -t agentos-web .
FROM node:22-alpine AS base
RUN corepack enable && apk add --no-cache libc6-compat
WORKDIR /app

FROM base AS build
COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm build

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=build /app /app

# Applies Prisma migrations, then exits. Run before api/worker on each deploy.
FROM runtime AS migrate
WORKDIR /app/packages/db
CMD ["pnpm", "migrate:deploy"]

FROM runtime AS api
WORKDIR /app/apps/api
EXPOSE 4000
CMD ["node", "dist/main.js"]

FROM runtime AS worker
WORKDIR /app/apps/worker
CMD ["node", "dist/main.js"]

FROM runtime AS web
WORKDIR /app/apps/web
EXPOSE 3100
CMD ["pnpm", "start"]
