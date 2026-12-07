# Pre-launch pass (security, observability, deploy)

Status: built; awaiting review. This is the last cross-cutting pass in ADR 0002, after M9.
It also covers the deploy shape that ADR 0004 asks for: one deployment per store.

Scope:

- A security audit of M2–M9, skipping what hardening passes 1–3 already fixed.
- Observability: logs, health, failed background jobs, error reporting.
- Deployment: images, one compose project per store, the Caddy edge, releases, backups and restore.
- A fix for each finding, each with a test. One migration (`store_identity`). No new dependency.

## Findings and fixes

Severity: **high** = exploitable, loses data, or breaks a legal duty; **medium** = a rule in CLAUDE.md broken, or a failure that corrupts state or takes a route down; **low** = missing defence in depth.

| #   | Finding                                                                                                                                                                                                                                             | Sev    | Fix                                                                                                                                                                                                                                                                                                                                                                                           |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Nothing stopped two stores from sharing a Redis, database or bucket (ADR 0004's rule was configuration only). Every store uses the same queue names and object keys. One store's worker would run the other's jobs, or serve the other's GMC feed.  | high   | `StoreIdentityService` (boot, API and worker). The first boot writes `STORE_ID` into `store_identity` (DB), `pgah:store-id` (Redis) and `.store-id` (bucket). A later boot with a different `STORE_ID` refuses to start. An emptied Redis is simply claimed again.                                                                                                                            |
| 2   | The API and worker used Nest's default logger, which prints `debug`. `DomainEventsService` logs each event payload at debug, and some payloads carry a customer's email. Production logs would have held personal data (hardening-1 deferred this). | medium | `AppLogger` (`common/logger.ts`): `LOG_LEVEL` defaults to `log` in production and JSON lines go to stdout. Every line is redacted: Stripe/Resend keys, webhook secrets, connection-string passwords, `Bearer`/`Basic` values, order-status tokens and email local parts. `LOG_LEVEL=debug` is refused in production.                                                                          |
| 3   | The storefront had no Content-Security-Policy.                                                                                                                                                                                                      | medium | `middleware.ts` + `lib/csp.ts` send a nonce-based CSP with `'strict-dynamic'`. Stripe.js, its frames (`js.stripe.com`, `hooks.stripe.com`) and `api.stripe.com` are allowed. `object-src`/`base-uri` are `'none'`, `frame-ancestors 'none'`, `form-action 'self'`. Every page now renders per request, because a prerendered page can't carry a fresh nonce. Fetch data caching is unchanged. |
| 4   | Order-status links carry their access token in the path (hardening-3 deferred this). The token reached access logs, and the browser sent the full URL as `Referer` on same-origin requests. The page could also be cached.                          | medium | `/orders/status/*`: `Referrer-Policy: no-referrer`, `Cache-Control: private, no-store`, `X-Robots-Tag: noindex`. The API access log and error log redact the token and drop query strings. Caddy's log filter redacts both the storefront path and the API path.                                                                                                                              |
| 5   | Production settings were checked only on first use. A store missing `ORDER_LINK_SECRET` booted, took a payment, and failed at the confirmation email. Resend and the feed worked the same way.                                                      | medium | `assertProductionConfig` runs at boot in the API and the worker. It lists every problem at once: `STORE_ID`, DB/Redis/S3, `ORDER_LINK_SECRET` (32+), Stripe key and webhook secret, `TAX_PROVIDER=stripe`, Resend, https `STOREFRONT_URL`/`ADMIN_URL`, no debug logging, no `PRISMA_LOG_QUERIES`. A failed boot exits non-zero, so the release stops.                                         |
| 6   | A job that failed its last attempt left only one log line. A dead worker was noticed only when emails stopped.                                                                                                                                      | medium | On a final failure the worker emits `job.failed`. EmailService turns it into an operator alert, at most one per job type per hour. The worker writes a heartbeat to Redis every 30 s. `GET /api/v1/ops/queues` (new permission `system:read`, OWNER/ADMIN) shows queue counts, the last 10 failures per queue (name, id, redacted reason; never payloads) and whether the worker is alive.    |
| 7   | `create-admin` took the password as a command-line argument. That leaves it in shell history, in `ps` output, and in the recorded `docker compose run` command.                                                                                     | low    | The password comes from `ADMIN_PASSWORD` or stdin. A second argument that isn't a role is refused as a probable password, and the error doesn't echo it.                                                                                                                                                                                                                                      |
| 8   | The storefront's site URL and Stripe publishable key were `NEXT_PUBLIC_*`, inlined at build time. Every store would need its own image build.                                                                                                       | low    | `SITE_URL` and `STRIPE_PUBLISHABLE_KEY` are read when the page renders; the old names still work as a fallback. `robots.txt` is rendered per request. One image serves every store.                                                                                                                                                                                                           |

Also new:

- `X-Request-Id` on every API response. The API keeps an incoming id from Caddy if it is well-formed and replaces anything else. The id appears in the access-log line and in the 500 error log.
- `GET /api/v1/health/ready` checks Postgres and Redis (2 s timeout each) and returns 503 when either is down. It reports `ok`/`down` only, never error text.
- The worker serves `/health` and `/health/ready` on internal port `WORKER_HEALTH_PORT` (4100). Ready means the DB and Redis answer and every queue consumer is running.
- Uncaught exceptions are logged as `fatal` and the process exits (the container restarts it). Unhandled rejections are logged. The API handles SIGTERM gracefully.

## Checked and found sound

- **Authz:** every admin controller has `AdminSessionGuard` + `PermissionsGuard`, and services check again. The only public routes are auth (rate-limited), cart/checkout (shopper guard, rate-limited), storefront reads, the order-status link (HMAC, rate-limited), webhooks (signature) and the feed fetch (Basic auth, off when unset).
- **Webhooks:** the signature is checked over the raw body before anything is parsed; events are exactly-once (hardening-2, M6). No change.
- **Rate limits:** auth, cart, checkout, payment, order-status and the feed fetch are limited per IP, and per email for login and reset. Per-IP limiting depends on the edge writing the client address; see "Edge" below.
- **Secrets in code:** none. `.env.example` documents every variable; the new ones are `STORE_ID`, `LOG_LEVEL`, `LOG_FORMAT`, `LOG_ACCESS`, `WORKER_HEALTH_PORT`, `SITE_URL` and `STRIPE_PUBLISHABLE_KEY`.
- **Storefront read API is not rate-limited, on purpose.** Server-side renders reach the API from the storefront process, so they all share one IP bucket. A limit there would throttle every shopper together. Abuse protection for public pages belongs at the edge (see Open questions).

## Observability

| Signal          | Where                                                                                                                                                                                  |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| App logs        | stdout, one JSON object per line (`time`, `level`, `context`, `msg`, fields). Docker `json-file`, 5 × 20 MB per container.                                                             |
| Access log      | API: `context: "Access"` lines (`requestId`, method, path without query, status, `durationMs`, ip). Caddy: `/var/log/caddy/<store>-shop.log` and `-admin.log`, kept 14 days, redacted. |
| Health          | API `/api/v1/health` (live), `/api/v1/health/ready` (DB + Redis). Worker `:4100/health`, `/health/ready`. Docker healthchecks use the ready probes; `release.sh` waits for them.       |
| Background jobs | `job.failed` alert email (hourly per job type), `GET /api/v1/ops/queues`, worker heartbeat. Existing alerts are unchanged: sync halted, feed halted/warned, dispute opened.            |
| Errors          | 500s are logged with the request id and the stack, redacted.                                                                                                                           |

**Buy, don't build: error tracking and uptime.** Error grouping, deduplication and alerting are not worth building: Sentry's free tier does them. Adding it means one dependency (`@sentry/node` plus `@sentry/nextjs`) and a DSN per store. The two places to report from already exist: `ErrorFilter`'s 500 branch and `OpsService.reportJobFailure`. It is not added here because a new dependency needs the owner's decision (see Open questions). Uptime: point an external monitor (UptimeRobot, Better Stack; both free at this scale) at `https://<store>/api/v1/health/ready` and at the home page, alerting by SMS. Nothing on the server can report that the server itself is down.

## Deployment (ADR 0004)

```
deploy/
  Dockerfile               one image per release: api, worker, storefront, admin, migrate
  store/compose.yml        one compose project per store
  stores/store.env.example template; real files deploy/stores/<STORE_ID>.env are git-ignored
  edge/compose.yml         one Caddy for the server; the only published ports (80, 443)
  edge/Caddyfile           shared snippets: XFF overwrite, request id, log redaction, HSTS
  edge/sites/<store>.caddy one site file per store
  scripts/release.sh       build once, back up + migrate every store, then roll out every store
  scripts/backup.sh        pg_dump per store, off-site copy, 7 days local
  scripts/restore.sh       restore a dump into a store (refuses another store's dump)
  scripts/restore-check.sh restore the newest dump into a throwaway container and check it
```

### Per store

- **Own containers:** Postgres 17 and Redis 8 (AOF, password). They sit on the store's `data` network (`internal: true`: no route out, no published port). API and worker also join `egress` for Stripe, Resend and S3.
- **Own bucket** (provider S3, e.g. R2; MinIO stays dev-only), own Stripe and Merchant Center accounts, own `ORDER_LINK_SECRET`, own `STORE_ID`. The store-identity check enforces the database/Redis/bucket split even if an env file is copied carelessly.
- **Edge network** `<STORE_ID>-edge` holds only that store's api, storefront and admin, plus Caddy. Caddy reaches the upstreams by unique container name (`<STORE_ID>-api-1`). Inside a store the storefront reaches the API as `http://api:4000`, a name no other store's container has on that network.

### Edge (Caddy)

- **Client address:** Caddy is the first hop and has no `trusted_proxies`. It sets `X-Forwarded-For` to the connecting address (`header_up X-Forwarded-For {remote_host}`), overwriting anything the client sent. The API trusts private-network peers only (hardening-3), so rate limits and audit see the address Caddy wrote. The API and Next ports are never published; `deploy-config.test.ts` checks this.
- **Shop domain:** webhooks, the GMC fetch and the health probes go straight to the API. Everything else goes to the storefront, which proxies only its allowlist (`carts/current`, `checkouts`, `auth/customer`, `account`, `order-status`, `storefront`). Admin routes are not reachable on the shop domain.
- **Admin domain:** `/api/v1/*` goes to the API and the rest to the admin app, all on one origin: first-party cookies, no CORS. Optional: restrict `admin.` to known IPs with a `remote_ip` matcher.
- HSTS (1 year, no preload until every subdomain is on HTTPS), compression, 1 MB request limit on the shop, 30 MB on admin (uploads are capped at 20–25 MB in the API).

### Releasing

```bash
deploy/scripts/release.sh v1.0.0      # any git ref
```

1. Builds `pgautohub:<sha>` once.
2. For each store in `deploy/stores/*.env`: starts its Postgres and Redis, dumps the database (`pre-<sha>`), then runs `prisma migrate deploy`. The first failure stops the release before any app switches.
3. For each store: `up -d` api, worker, storefront and admin, then waits for the api and worker to report ready.
4. Appends the release to `deploy/stores/.release`.

**Migration rule this depends on:** a migration must work with the previous release's code, because stores are migrated before any of them switch and a rollback runs old code on the new schema. Add first, backfill, switch the code, and drop a release later. Rollback = `release.sh <previous ref>`; migrations are forward-only.

### First boot of a store

1. Copy `stores/store.env.example` to `stores/<id>.env` and generate every secret fresh.
2. Copy `edge/sites/pgautohub.caddy` to `edge/sites/<id>.caddy`, add `<id>-edge` to `edge/compose.yml`, and point DNS at the server.
3. Run `release.sh <ref>`. The store's network exists after this. Then run `docker compose -p edge -f deploy/edge/compose.yml up -d`.
4. Create the owner, without the password reaching shell history:
   `read -rs ADMIN_PASSWORD && export ADMIN_PASSWORD && docker compose -p <id> -f deploy/store/compose.yml --env-file deploy/stores/<id>.env run --rm -e ADMIN_PASSWORD api node dist/scripts/create-admin.js owner@example.com OWNER`
   (with `IMAGE` and `STORE_ENV_FILE` exported as `release.sh` does), then enable 2FA.
5. Set up Stripe: a webhook to `https://<domain>/api/v1/webhooks/stripe` with the events listed in `.env.example`. Set up Merchant Center: a fetch of `https://<domain>/api/v1/feeds/gmc.xml` with the Basic credentials.
6. Add the uptime monitor and the backup cron.

### Backups and restore

- **Nightly:** `15 3 * * * deploy/scripts/backup.sh all`. Each store gets a `pg_dump --format=custom` run inside its own Postgres container (no port needed). The dump is copied to that store's `BACKUP_S3_URI`, which must be a private, encrypted bucket that is not the media bucket, with write-only credentials. Local dumps are kept 7 days; set a ~35-day lifecycle rule off-site. Every release also takes a `pre-<sha>` dump.
- **Not dumped:** Redis (queues refill from schedules and the outbox; losing sessions means users sign in again). The media bucket: turn on provider versioning for the originals; derivatives and feeds can be rebuilt.
- **Restore:** `restore.sh <store.env> <dump> --yes`. It checks that the dump's `store_identity` matches, stops the apps, takes a `pre-restore` dump, runs `pg_restore --clean --single-transaction`, migrates, and starts the apps.
- **Restore test:** `restore-check.sh <store.env>` monthly. It restores the newest dump into a throwaway container and checks the store id, table count, migrations and the latest order. A backup that has never been restored doesn't count.

### Local dry run (one PC, Docker Desktop)

Runs a whole store the way the VPS will: the production image, the store's compose project, the Caddy edge, and the real scripts. `deploy/local/` holds the only differences: an S3 server (MinIO) inside the store's project, the edge on ports 8080/8443 with Caddy's local CA, and a site file for `pgautohub.localhost` / `admin.pgautohub.localhost` (browsers resolve `*.localhost` to this machine).

1. Create `deploy/stores/local.env` from `store.env.example` with `STORE_ID=local`, `S3_ENDPOINT=http://minio:9000`, `https://pgautohub.localhost:8443` origins, fresh secrets, and placeholder `sk_test_…` / `whsec_…` / `re_…` values (the boot check accepts them; calls to Stripe and Resend fail).
2. Run `release.sh` **from a separate clone**: it checks out the ref it releases, so never run it in a working checkout. In the clone:
   `BACKUP_DIR=<folder> DEPLOY_COMPOSE_EXTRA=deploy/local/store.override.yml deploy/scripts/release.sh <ref>`
3. `ACME_EMAIL=dry-run@example.invalid docker compose -p edge -f deploy/edge/compose.yml -f deploy/local/edge.override.yml up -d`
4. Open `https://pgautohub.localhost:8443` (accept the local CA's certificate, or use `curl -k`).

`DEPLOY_COMPOSE_EXTRA` is the scripts' only hook for this; unset on a server, nothing changes.

**Run 2026-12-06.** What worked first time:

- the image build
- migrations on an empty database (13 applied)
- the store-identity claim in DB, Redis and bucket
- api/worker health
- TLS, HSTS and the CSP nonce through Caddy
- robots.txt, sitemap and readiness
- the feed fetch refused without credentials
- admin routes not reachable through the storefront
- `backup.sh`
- `restore-check.sh`
- `release.sh` for one ref, then a second, then a rollback to the first

It found five bugs, each fixed and guarded in `deploy-config.test.ts`:

| #   | Bug                                                                                                                                                                                                                                                                                                        | Fix                                                                                                             |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| 1   | The image's storefront proxied every shopper call (cart, checkout, account, order status) to `localhost:4000`, so every one failed. Turbo runs tasks in strict env mode and drops undeclared variables, so `next build` never saw the Dockerfile's `API_URL`. Dev hides it: there the API is on localhost. | `turbo.json` declares `env: ["API_URL"]` for `build`.                                                           |
| 2   | `restore.sh` accepted a dump with no `store_identity` row (only a dump naming another store was refused). Restoring one put another database's data in the store, and the next boot would have claimed it as this store's.                                                                                 | A dump with no identity is refused too; both checks run before anything is stopped.                             |
| 3   | `restore.sh` with a relative env-file path failed at the migrate step, after the database had been replaced and with the apps stopped: compose resolves `env_file:` against the compose file's folder.                                                                                                     | `store_compose` makes the path absolute.                                                                        |
| 4   | `release.sh` checks out the ref it releases, which rewrites the running script; bash reads scripts as it goes, so a rollback to a ref with a different `release.sh` could run a mix of both.                                                                                                               | The script body is one function, parsed before it runs.                                                         |
| 5   | The Dockerfile copied all source before `pnpm install`, so every release downloaded all ~750 packages again; a slow registry timed one build out.                                                                                                                                                          | Install from the manifests first (a cached layer) with the pnpm store as a build cache; source is copied after. |

Not covered locally:

- the off-site copy (`BACKUP_S3_URI`)
- Let's Encrypt certificates
- real Stripe/Resend calls
- product images, because `S3_PUBLIC_URL` isn't routed through the edge in the local setup

The image is 1.7 GB, because it includes dev dependencies and the full source. That is acceptable for one VPS. Pruning it is a later optimisation.

## Properties, and the test that holds each one

| Property                                                                                                                                                                                                                                                                                                                                                                                                              | Test                                             |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| A deployment pointed at another store's DB, Redis or bucket does not boot; claims are idempotent; an emptied Redis is re-claimed; the DB allows one identity row                                                                                                                                                                                                                                                      | `apps/api/src/common/store-identity.test.ts`     |
| Production refuses missing or malformed settings and lists them all, never echoing a secret                                                                                                                                                                                                                                                                                                                           | `common/production-config.test.ts`               |
| No debug lines in production; JSON format; keys, secrets, tokens and emails redacted, stack traces included                                                                                                                                                                                                                                                                                                           | `common/logger.test.ts`                          |
| Every request gets an X-Request-Id (incoming kept only if well-formed); the access log has no query string or token; probes aren't logged                                                                                                                                                                                                                                                                             | `common/access-log.test.ts`                      |
| Readiness is 503 when the DB or Redis is down or hangs, with no error text                                                                                                                                                                                                                                                                                                                                            | `health/health.controller.test.ts`               |
| Worker probes: live, ready, 503 when a consumer stops or the check throws, nothing else served                                                                                                                                                                                                                                                                                                                        | `worker-health.test.ts`                          |
| A retried failure emits nothing; the final one emits a redacted `job.failed`; one alert per job type per hour; queue view for OWNER/ADMIN only (STAFF, FULFILLMENT 403, anonymous 401); stale heartbeat = unhealthy                                                                                                                                                                                                   | `ops/ops.test.ts`                                |
| `system:read` is OWNER/ADMIN only                                                                                                                                                                                                                                                                                                                                                                                     | `packages/shared/src/auth/permissions.test.ts`   |
| CSP: nonce + strict-dynamic, no unsafe-inline/eval in production, Stripe frames/API only, same nonce on request and response; order-status pages get no-referrer/no-store; matcher skips the API and assets                                                                                                                                                                                                           | `apps/storefront/src/lib/csp.test.ts`            |
| `SITE_URL` (run time) wins over the build-time name                                                                                                                                                                                                                                                                                                                                                                   | `apps/storefront/src/lib/site.test.ts`           |
| create-admin never takes the password from argv                                                                                                                                                                                                                                                                                                                                                                       | `apps/api/src/scripts/create-admin-args.test.ts` |
| No store publishes a port; data network has no route out; edge network per store; Caddy overwrites XFF on every upstream and trusts no proxy; the Caddy redaction pattern redacts both token paths; webhooks and feed go to the API; the storefront proxy is built against `http://api:4000`; `restore.sh` refuses unmarked dumps; `release.sh` is parsed before checkout; local overrides stay out of a real release | `apps/api/src/deploy-config.test.ts`             |

The shell scripts and the image build have no unit tests; `deploy-config.test.ts` guards their rules as text, and the local dry run below exercised them end to end. Repeat that dry run on the VPS before launch. Checked in a browser on the dev storefront (2026-12-06): the CSP header is sent with a fresh nonce, every Next script carries it, there are no console violations, client components hydrate (add to cart works through the proxy), and `/orders/status/*` gets `no-referrer`, `no-store` and `noindex`. Stripe test mode, checked 2026-12-07 on the dev storefront: the Payment Element loads under the CSP with no violations, card 4242 pays, Stripe redirects to the order-status page, the webhook (forwarded by the Stripe CLI) marks the order PAID once and creates its shipment, and the page shows "payment is confirmed". The 3-D Secure test card (4000 0025 0000 3155) opens Stripe's challenge inside the page under the CSP and, once completed, pays the same way.

## Decisions worth knowing

- **Postgres and Redis per store as containers**, not one shared server with several databases. It costs ~100 MB of RAM per store and buys independent upgrades, backups and restores, and no shared superuser.
- **One image for all processes and stores.** The image is larger than per-app images, but one tag is one release.
- **The storefront renders every page per request.** The cost is CPU on listing pages; the API data cache still absorbs the reads. It is what a nonce CSP requires, and it removes build-time per-store settings.
- **The API access log is on by default** and duplicates Caddy's. It carries the request id and the client address as the API resolved it. Turn it off with `LOG_ACCESS=0` if the volume matters.

## Open questions (owner's decision, not built)

1. **Error tracking:** add Sentry (one dependency per app, a DSN per store, free tier)? Recommended.
2. **Per-store branding** (ADR 0004's table: storefront name and copy, email `STORE_NAME`, TOTP issuer, admin title, logo/colours, legacy redirects): env vars, or one settings file per store? Needed before store #2, not for launch.
3. **GMC item ids:** keep Shopify's `shopify_US_<product>_<variant>` ids (history and performance carry over) or switch to SKUs (clean, but Merchant Center treats every item as new)?
4. CLAUDE.md open questions (0)–(2): Merchant API push, an owner override for halted syncs, and a scheduled supplier pull for the v1 exit criterion.
5. **Edge abuse protection** for public pages (storefront reads aren't rate-limited; see above): a CDN/WAF in front (e.g. Cloudflare's free plan), or a Caddy rate-limit plugin (a custom Caddy build)?
