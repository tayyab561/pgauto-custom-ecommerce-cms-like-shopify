# M2 — Auth, RBAC, Audit

Status: complete. Strategy and its alternatives: [ADR 0003](../decisions/0003-auth.md).

Admin and customer authentication, role-based authorization enforced at the
service layer, TOTP two-factor with recovery codes, Redis rate limiting, and an
append-only audit trail.

## Shape

| Concern              | Where                                       | Note                                                    |
| -------------------- | ------------------------------------------- | ------------------------------------------------------- |
| Password hashing     | `packages/shared/src/auth/password.ts`      | argon2id, OWASP parameters                              |
| TOTP + base32        | `packages/shared/src/auth/{totp,base32}.ts` | RFC 6238 / RFC 4648, verified against published vectors |
| Role matrix          | `packages/shared/src/auth/permissions.ts`   | in code, not a table                                    |
| Permission decisions | `apps/api/src/common/authz.service.ts`      | the only place a decision is made                       |
| Sessions             | `apps/api/src/auth/session.service.ts`      | Redis, hashed keys                                      |
| Audit trail          | `apps/api/src/audit/audit.service.ts`       | field-level before/after diff                           |

## Endpoints

| Method   | Route                                           | Guard                                  | Notes                                  |
| -------- | ----------------------------------------------- | -------------------------------------- | -------------------------------------- |
| POST     | `/api/v1/auth/admin/login`                      | rate limit 5 / 5 min                   | Returns `totp_required` when 2FA is on |
| POST     | `/api/v1/auth/admin/login/totp`                 | rate limit 10 / 5 min                  | TOTP code or a recovery code           |
| POST     | `/api/v1/auth/admin/logout`                     | admin session                          |                                        |
| GET      | `/api/v1/auth/admin/me`                         | admin session                          |                                        |
| POST     | `/api/v1/auth/admin/password`                   | admin session                          | Revokes every session                  |
| POST     | `/api/v1/auth/admin/totp/setup`                 | admin session                          | 409 while 2FA is already on            |
| POST     | `/api/v1/auth/admin/totp/enable`                | admin session                          | Returns 10 recovery codes, shown once  |
| POST     | `/api/v1/auth/admin/totp/disable`               | admin session, rate limit 5 / 15 min   | Needs `currentPassword` + `code`       |
| GET/POST | `/api/v1/admin-users`                           | `admin_user:read` / `admin_user:write` | Owner only                             |
| PATCH    | `/api/v1/admin-users/:id/active`                | `admin_user:write`                     | Not yourself, not the last owner       |
| GET      | `/api/v1/audit-logs`                            | `audit:read`                           | Filter by `subjectType` + `subjectId`  |
| PATCH    | `/api/v1/variants/:id/price`                    | `product:write`                        | The M2 slice of catalog writes         |
| POST     | `/api/v1/auth/customer/{register,login,logout}` | rate limited                           | Separate cookie and namespace          |
| GET      | `/api/v1/auth/customer/me`                      | customer session                       |                                        |

## Role matrix

| Permission         | OWNER | ADMIN | STAFF | FULFILLMENT |
| ------------------ | :---: | :---: | :---: | :---------: |
| `product:read`     |  ✅   |  ✅   |  ✅   |     ✅      |
| `product:write`    |  ✅   |  ✅   |  ✅   |      —      |
| `product:delete`   |  ✅   |  ✅   |   —   |      —      |
| `inventory:read`   |  ✅   |  ✅   |  ✅   |     ✅      |
| `inventory:write`  |  ✅   |  ✅   |   —   |      —      |
| `supplier:sync`    |  ✅   |  ✅   |   —   |      —      |
| `order:read`       |  ✅   |  ✅   |  ✅   |     ✅      |
| `order:fulfill`    |  ✅   |  ✅   |   —   |     ✅      |
| `order:refund`     |  ✅   |  ✅   |   —   |      —      |
| `feed:publish`     |  ✅   |  ✅   |   —   |      —      |
| `audit:read`       |  ✅   |  ✅   |   —   |      —      |
| `settings:write`   |  ✅   |   —   |   —   |      —      |
| `admin_user:write` |  ✅   |   —   |   —   |      —      |

`OWNER` is defined as _every_ permission, so a permission added later reaches
the owner automatically and every other role not at all — new capabilities fail
closed.

## Enforcement happens twice, deliberately

```
Controller  @RequirePermission('admin_user:write')   <- early rejection, documentation
Service     this.authz.require(actor, 'admin_user:write')   <- the check that counts
```

The service check is authoritative because HTTP is not the only caller. Queue
workers (M4 supplier sync), CSV importers, and CLI scripts reach services
directly; a controller-only guard would wave all of them through. Tests prove
the service refuses a staff actor even with no HTTP request involved.

Services receive an `Actor` as their first argument rather than reading ambient
request state, which is what makes `SYSTEM` actors possible for background jobs
without faking a session.

## Security properties, and the test that holds each one

| Property                                                                     | Test                                    |
| ---------------------------------------------------------------------------- | --------------------------------------- |
| Staff cannot perform an owner-only action (HTTP **and** direct service call) | `src/auth/rbac.test.ts`                 |
| A refused write changes nothing in the database                              | `rbac.test.ts`, `audit.test.ts`         |
| Audit records actor, subject, and before/after price                         | `src/audit/audit.test.ts`               |
| No audit entry is written when a caller is refused                           | `audit.test.ts`                         |
| Unknown account and wrong password are indistinguishable                     | `src/auth/auth.test.ts`                 |
| A deactivated account cannot be identified from the error                    | `auth.test.ts`                          |
| Deactivating an admin ends live sessions immediately                         | `auth.test.ts`                          |
| Password change revokes every session                                        | `auth.test.ts`                          |
| A customer session cannot reach an admin route, under either cookie name     | `auth.test.ts`                          |
| Redis holds no raw session token                                             | `auth.test.ts`                          |
| Rate limiting blocks the correct password too, once tripped                  | `auth.test.ts`                          |
| Rate-limit keys contain no plaintext email                                   | `auth.test.ts`                          |
| A TOTP challenge is single-use; a recovery code is single-use                | `auth.test.ts`                          |
| Recovery codes are stored hashed                                             | `auth.test.ts`                          |
| TOTP matches RFC 6238 published vectors                                      | `packages/shared/src/auth/totp.test.ts` |

Hardening pass 1 added: TOTP codes are single-use, a challenge dies after 5
wrong codes, 2FA can't be removed with a session alone, sessions have an
absolute lifetime (admin 3 days, customer 90), "log out everywhere" no longer
misses long-lived sessions, and `audit_logs` is append-only in the database.
Each has a test in `src/auth/auth-hardening.test.ts` or
`src/audit/audit-integrity.test.ts`; see [hardening-1.md](hardening-1.md).

## Manual verification

Start infrastructure and the API:

```bash
docker compose up -d
pnpm --filter @pgautohub/db exec prisma migrate deploy
pnpm --filter @pgautohub/api dev
```

Create the first owner (there is no admin self-signup):

```bash
ADMIN_PASSWORD='a-long-enough-password' pnpm --filter @pgautohub/api exec node dist/scripts/create-admin.js owner@example.com OWNER
```

Sign in, keeping the session cookie in a jar:

```bash
curl -i -c jar.txt -X POST http://localhost:4000/api/v1/auth/admin/login -H "content-type: application/json" -d "{\"email\":\"owner@example.com\",\"password\":\"a-long-enough-password\"}"
```

Confirm the session works, then create a staff user:

```bash
curl -b jar.txt http://localhost:4000/api/v1/auth/admin/me
```

```bash
curl -b jar.txt -X POST http://localhost:4000/api/v1/admin-users -H "content-type: application/json" -d "{\"email\":\"staff@example.com\",\"password\":\"another-long-password\",\"role\":\"STAFF\"}"
```

Sign in as that staff user in a second jar and confirm the owner-only route is
refused with **403** and a message naming `admin_user:write`:

```bash
curl -i -c staff.txt -X POST http://localhost:4000/api/v1/auth/admin/login -H "content-type: application/json" -d "{\"email\":\"staff@example.com\",\"password\":\"another-long-password\"}"
```

```bash
curl -i -b staff.txt -X POST http://localhost:4000/api/v1/admin-users -H "content-type: application/json" -d "{\"email\":\"nope@example.com\",\"password\":\"another-long-password\",\"role\":\"OWNER\"}"
```

Change a variant price as the owner, then read the trail — `before` and `after`
should show only `priceMinor`:

```bash
curl -b jar.txt -X PATCH http://localhost:4000/api/v1/variants/<VARIANT_ID>/price -H "content-type: application/json" -d "{\"priceMinor\":24999}"
```

```bash
curl -b jar.txt "http://localhost:4000/api/v1/audit-logs?subjectType=variant&subjectId=<VARIANT_ID>"
```

Trip the rate limiter — the sixth attempt returns **429** with `retryAfter`:

```bash
for i in 1 2 3 4 5 6; do curl -s -o /dev/null -w "%{http_code}\n" -X POST http://localhost:4000/api/v1/auth/admin/login -H "content-type: application/json" -d "{\"email\":\"owner@example.com\",\"password\":\"wrong\"}"; done
```

Get a variant id for the commands above with:

```bash
docker exec pgautohub-custom-ecommerce-store-postgres-1 psql -U pgautohub -d pgautohub -t -c "SELECT id, sku, price_minor FROM variants LIMIT 3;"
```

## Known gaps, deliberately deferred

- ~~No password reset by email~~ — customers: done in M7
  ([orders.md](orders.md#customer-password-reset-and-email-verification)).
  **Admin** password reset by email is still not built: an owner resets an
  admin's password directly.
- **No CSRF token.** Mitigated by `sameSite=lax` plus requiring
  `content-type: application/json` on mutating routes, which blocks the simple
  cross-origin form post CSRF depends on. Revisit if a route ever accepts form
  encoding.
- ~~Customer email verification~~ — done in M7. Nothing requires a verified
  address yet (checkout works for guests); it is recorded for later use.
- **`admin_users` has no soft delete.** Deactivation (`is_active`) is the
  intended off-switch, and the audit trail keeps the actor's email as a
  snapshot, so history survives a hard delete.
