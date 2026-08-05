# PG AutoHub — Custom eCommerce Platform

Single-store eCommerce platform for an automotive parts store (wheels + car
care), replacing Shopify. See [docs/architecture.md](docs/architecture.md) and
the ADRs in [docs/decisions/](docs/decisions/) for the why behind everything.

## Prerequisites

| Tool           | Version    | Notes                                |
| -------------- | ---------- | ------------------------------------ |
| Node.js        | ≥ 22 (LTS) | https://nodejs.org                   |
| pnpm           | ≥ 9        | `npm install -g pnpm`                |
| Docker Desktop | current    | Postgres, Redis, MinIO for local dev |

## Setup

```bash
# 1. Install dependencies
pnpm install

# 2. Create your env file (defaults match docker-compose)
cp .env.example .env

# 3. Start infrastructure (Postgres :5432, Redis :6379, MinIO :9000/:9001)
docker compose up -d

# 4. Run everything in dev mode
pnpm dev
```

Dev URLs:

- Storefront: http://localhost:3000
- Admin: http://localhost:3001
- API: http://localhost:4000/api/v1 — health check at `/api/v1/health`
- MinIO console: http://localhost:9001 (credentials in `.env`)

## Verify the scaffold

```bash
pnpm test          # all package test suites
pnpm lint          # eslint across all packages
pnpm build         # compile every app/package
docker compose ps  # all three services should be healthy
curl http://localhost:4000/api/v1/health   # {"status":"ok",...} while pnpm dev runs
```

## Repository layout

```
apps/
  api/          NestJS REST API + service layer (worker entrypoint arrives with queue work)
  storefront/   Next.js customer-facing storefront (port 3000)
  admin/        Next.js admin (Refine arrives in M3) (port 3001)
packages/
  db/           Prisma schema, migrations, client (models arrive in M1)
  shared/       Shared types + money utilities (integer minor units only)
docs/
  decisions/    Architecture Decision Records
  modules/      Per-module documentation, written as modules are built
```

## Conventions

Read [CLAUDE.md](CLAUDE.md) — it is the project constitution (stack, naming,
testing policy, and the standing rules). Highlights: money is integer minor
units everywhere; all writes go through the service layer; long-running work
goes in queues; storefront/feed availability come from one service.
