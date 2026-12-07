# syntax=docker/dockerfile:1
#
# One image per release, for every process of every store (ADR 0004):
# api, worker, storefront, admin and the migrate job all run this image with
# a different command (deploy/store/compose.yml). Nothing store-specific is
# baked in: per-store settings come from the environment at run time.
#
#   docker build -f deploy/Dockerfile -t pgautohub:$(git rev-parse --short HEAD) .

FROM node:24-bookworm-slim AS base
# openssl: Prisma's query engine. ca-certificates: Stripe, Resend, S3 over TLS.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN corepack enable
WORKDIR /app

FROM base AS build
# Dependencies first, from the manifests alone: this layer is reused by every
# release that leaves the lockfile alone, and the package store is a build
# cache, so a source-only release downloads nothing. With source copied
# first, every release fetched all ~750 packages again, and a slow registry
# failed the release (local dry run, 2026-12-06).
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/
COPY apps/admin/package.json apps/admin/
COPY apps/storefront/package.json apps/storefront/
COPY packages/db/package.json packages/db/
COPY packages/shared/package.json packages/shared/
RUN --mount=type=cache,id=pgautohub-pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store
COPY . .
RUN pnpm --filter @pgautohub/db exec prisma generate
# The storefront's rewrites are fixed at build time. Inside every store's
# compose project the API answers at http://api:4000, so this is the same for
# all stores and the image stays store-neutral.
ENV API_URL=http://api:4000 \
    NEXT_TELEMETRY_DISABLED=1
RUN pnpm build

FROM base AS runtime
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1
COPY --from=build --chown=node:node /app /app
USER node
# Overridden per service in compose; the API by default.
WORKDIR /app/apps/api
CMD ["node", "dist/main.js"]
