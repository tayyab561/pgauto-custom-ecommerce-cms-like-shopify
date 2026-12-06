# Architecture

Single-store eCommerce platform. TypeScript monorepo per [ADR 0001](decisions/0001-stack.md),
scope per [ADR 0002](decisions/0002-scope.md).

## System overview

```mermaid
flowchart TB
    subgraph clients [Clients]
        Shopper[Shopper browser]
        Admin[Admin browser]
        Google[Google Merchant Center]
    end

    subgraph apps [Apps — pnpm monorepo]
        SF[storefront<br/>Next.js SSR/ISR]
        AD[admin<br/>Next.js + Refine]
        API[api<br/>NestJS REST]
        WK[worker<br/>NestJS + BullMQ<br/>same codebase, separate process]
    end

    subgraph data [Data]
        PG[(PostgreSQL<br/>system of record + FTS)]
        RD[(Redis<br/>queues, cache, rate limits)]
        S3[(S3 / MinIO<br/>media + feeds + supplier files)]
    end

    subgraph external [External services]
        Stripe[Stripe<br/>payments + tax]
        Resend[Resend<br/>transactional email]
        Suppliers[Supplier files<br/>CSV/XLSX upload or URL]
    end

    Shopper --> SF
    Admin --> AD
    Google -->|fetch feed / Content API push| API
    SF --> API
    AD --> API
    API --> PG
    API --> RD
    API -->|enqueue jobs| RD
    RD -->|consume jobs| WK
    WK --> PG
    WK --> S3
    API --> S3
    API <--> Stripe
    Stripe -->|webhooks| API
    WK --> Resend
    Suppliers --> API
```

## Component responsibilities

| Component                      | Owns                                                                                                          | Never does                                         |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| `apps/storefront`              | Rendering, SEO markup, JSON-LD, sitemap. Reads via API only.                                                  | Business logic, price/total math, direct DB access |
| `apps/admin`                   | Admin UI (Refine + shadcn/ui). Reads/writes via API only.                                                     | Business logic, direct DB access                   |
| `apps/api` (web)               | REST endpoints, auth, validation (zod), **service layer** (all business rules), domain events, webhook intake | Long-running work in the request cycle             |
| `apps/api` (worker entrypoint) | BullMQ consumers: supplier sync, image derivatives, feed generation, emails, cleanup                          | Handling HTTP                                      |
| `packages/db`                  | Prisma schema, migrations, seed                                                                               | Business logic                                     |
| `packages/shared`              | Types, zod schemas, domain event definitions, money utils                                                     | Runtime service code                               |

### The one-truth rule (business-critical)

`AvailabilityService` (in the API service layer) is the **single** source for
price + availability of a variant. Its consumers:

1. Storefront product page (buy button + JSON-LD offer)
2. GMC feed generator
3. Cart validation

These can never disagree because they cannot compute the answer themselves.
A test asserts that a stock mutation changes storefront JSON-LD and feed output
in lockstep. This invariant exists because a feed/page mismatch previously
caused a Merchant Center suspension.

## Data flow: browse → cart → checkout → payment → fulfillment

```mermaid
sequenceDiagram
    participant C as Shopper
    participant SF as Storefront (Next.js)
    participant API as API (service layer)
    participant PG as Postgres
    participant ST as Stripe
    participant WK as Worker

    C->>SF: browse product
    SF->>API: GET product (AvailabilityService)
    API-->>SF: price, availability (renders page + JSON-LD from same payload)
    C->>SF: add to cart (qty rules: min 4 / step 4 enforced server-side)
    SF->>API: POST cart line
    API->>PG: cart + price snapshot
    C->>SF: begin checkout
    API->>PG: reserve inventory (TTL)
    C->>SF: address, shipping rate rule, Stripe Tax calc
    SF->>API: create order (idempotency key)
    API->>ST: PaymentIntent
    C->>ST: confirm payment (3DS if required)
    ST-->>API: webhook: payment_succeeded (signature-verified, exactly-once)
    API->>PG: order → paid, reservation → committed, ledger entry
    API->>WK: enqueue confirmation email + supplier notification
    WK->>PG: fulfillment created per supplier warehouse
    Note over WK,PG: staff records supplier tracking # → order shipped → email
```

## Data flow: supplier sync (flagship workflow)

```mermaid
sequenceDiagram
    participant A as Admin
    participant API as API
    participant WK as Worker
    participant PG as Postgres

    A->>API: upload supplier file (CSV/XLSX) or trigger scheduled pull
    API->>WK: enqueue sync run (per-supplier mapping profile)
    WK->>WK: parse → map columns → match MPN→SKU<br/>(fallback transform only if primary miss)<br/>→ sum duplicate MPNs per location<br/>→ apply SKU exclusion rules
    WK->>PG: write DRY-RUN diff (matched / unmatched / changed / unchanged)
    WK->>WK: anomaly check: >30% SKUs would zero out?
    alt anomaly detected
        WK->>A: HALT + alert. Nothing written to inventory.
    else clean
        A->>API: review diff, click Apply
        API->>WK: enqueue apply
        WK->>PG: transactional apply — every change is a ledger row<br/>(reversible: rollback = compensating ledger entries)
        WK->>A: run report (history retained per run)
    end
```

Guarantees, in priority order:

1. A malformed file can never silently zero the catalog (anomaly halt is mandatory, not configurable off).
2. Supplier A's file can physically never touch supplier B's SKUs (exclusion enforced in the matcher, tested).
3. Every inventory change is an immutable ledger row; current stock is derivable from the ledger; any run is reversible.

## Domain events

All service-layer writes emit typed events (`product.updated`,
`inventory.changed`, `order.paid`, `sync.applied`, …) on an in-process bus that
also enqueues async consumers via BullMQ. This is the seam that later feeds
search indexing (v2), smart collections (v2), and webhooks (v3) without
touching core services.

## Directory layout

```
apps/
  api/          # NestJS — REST + service layer + worker entrypoint (src/main.ts, src/worker.ts)
  storefront/   # Next.js customer-facing
  admin/        # Next.js + Refine admin
packages/
  db/           # Prisma schema, migrations, seeds
  shared/       # types, zod schemas, domain events, money utils
docs/
  decisions/    # ADRs (numbered)
  modules/      # per-module docs written as modules are built
docker-compose.yml   # postgres, redis, minio
```

## Deployment shape (v1)

Single VPS. One Docker Compose project per store (ADR 0004): its own Postgres,
Redis and app processes (api, worker, storefront, admin), with provider S3 (one
bucket per store). One Caddy in front of every store (auto-TLS) is the only
thing with published ports. Nightly `pg_dump` per store to off-site storage,
with a scripted restore check. One image per release, applied to every store by
`deploy/scripts/release.sh`. Details: [pre-launch.md](modules/pre-launch.md).
