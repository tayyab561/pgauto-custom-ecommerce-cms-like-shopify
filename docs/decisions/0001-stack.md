# ADR 0001 — Technology Stack

- **Status:** Accepted
- **Date:** 2026-08-05
- **Deciders:** Tayyab (owner/solo developer)

## Context

Single-store eCommerce platform replacing Shopify for an automotive parts store
(~1,500 SKUs, wheels sold in sets of 4 + car care). Solo developer, no DevOps team.
Business-critical workloads: daily supplier CSV/XLSX inventory sync (two dropship
suppliers, per-location stock in FL/TX) and Google Merchant Center feed accuracy
(feed/landing-page availability mismatch previously caused an account suspension).

**Decisive input:** the developer's working language is **JavaScript/TypeScript**.
PHP would be new. This weighting matters more than any framework feature — the
person who must debug checkout at 2am must be fluent in the language it's written in.

## Options

- **Option A:** NestJS + PostgreSQL + Prisma + Redis (BullMQ) + Next.js
- **Option B:** Laravel + MySQL + Redis + Filament admin + Inertia/Vue

## Scoring

Scale 1–5, weighted by relevance to *this* project.

| Criterion | Weight | A: NestJS/Next.js | B: Laravel/Filament | Notes |
|---|---|---|---|---|
| Solo-developer velocity | ×3 | **4** | 2 | B would score 5 for a PHP developer. For a JS/TS developer, every Laravel convention, package, and error is a second language to learn while also building a business-critical system. Fluency beats framework ergonomics. |
| Admin panel build time | ×2 | 2 | **5** | B's biggest genuine win. Filament gives CRUD admin nearly free. In A we must build the admin — mitigated (not eliminated) by using **Refine + shadcn/ui + TanStack Table** rather than hand-rolling. |
| Storefront SEO quality | ×2 | **5** | 4 | Next.js: per-route SSR/ISR, streaming, image optimization, first-class structured-data control. Blade/Inertia SSR is workable but Inertia adds SEO friction. |
| Hosting cost & ops burden | ×2 | 3 | **4** | B is one deployable. A is 2–3 processes (API, storefront, worker) — but on a single VPS with Docker Compose + Caddy this is manageable, and it's the same containers dev and prod. |
| Hiring / handoff risk | ×1 | **4** | 4 | Both ecosystems have deep talent pools. Tie. |
| Commerce ecosystem maturity | ×1 | 3 | **4** | Laravel has Lunar/Cashier/Spatie. Node's Medusa exists but adopting it wholesale means fighting someone else's abstractions for our supplier-sync-centric needs. We use libraries (BullMQ, Stripe SDK, zod), not a commerce framework. |
| **Weighted total** | | **40** | **39** | Close on paper — but the velocity criterion compounds over 6+ months while admin build time is a one-time cost. |

## Decision

**Option A: TypeScript monorepo** — NestJS (API + queue workers via BullMQ),
PostgreSQL, Prisma, Redis, Next.js storefront, and an admin app built on
**Refine + shadcn/ui** to claw back most of Filament's admin advantage.

One deviation from Option B's spirit we adopt anyway: **PostgreSQL over MySQL**
regardless of stack — its full-text search is good enough to defer a search
engine entirely out of v1, and its transactional DDL makes migrations safer for
a solo operator.

### Why not hedge

The admin panel gap is real: budget **3–4 extra weeks** versus Filament. We pay
it because every hour of those weeks is spent in a language the developer can
move fast in, and because the storefront + feed layer — the part that got the
business suspended before — is strongest in Next.js.

## Strongest counterargument (stated honestly)

**Filament would put a working admin in your hands a month sooner, and the admin
is ~40% of this system's surface area.** Catalog CRUD, sync-run dashboards,
order management, mapping profiles — Filament generates most of that from schema.
If v1 slips badly on admin work, this ADR is the reason, and the fallback
position (rewrite admin only in Filament against the same Postgres database) is
ugly but real. We accept this risk with eyes open because a PHP codebase the
owner can't fluently debug is a worse standing risk than a slower admin build.

## Consequences

- Monorepo: pnpm workspaces + Turborepo. Apps: `api`, `storefront`, `admin`; packages: `db` (Prisma), `shared` (types, events, zod schemas).
- Queue work (supplier sync, image derivatives, feed generation) runs in BullMQ workers — a separate process entrypoint of the `api` app, same codebase.
- Search in v1 = Postgres FTS (see ADR 0002). Meilisearch is a v2 decision (future ADR 0003).
- Dev environment: Docker Compose (Postgres, Redis, MinIO) on Windows 11 + WSL2.
