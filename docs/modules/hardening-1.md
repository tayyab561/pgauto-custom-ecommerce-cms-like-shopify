# Hardening pass 1 (after M1–M3)

Status: complete. The first of the cross-cutting hardening passes ADR 0002
schedules every 2–3 modules. Done before M4, so supplier sync starts on a
base where the worker, the audit trail and the import pipeline it copies are
trustworthy.

Scope: an audit of everything M1–M3 shipped (auth, RBAC, audit trail,
catalog, CSV import, media, queue worker), fixing what was found, closing the
gaps the module docs had deferred to "the hardening pass", and a test for
every fix. No new features; one new migration (triggers only, no tables).

## Findings and fixes

Severity: **high** = exploitable or loses data; **medium** = a rule in
CLAUDE.md broken, or a failure that corrupts state; **low** = wrong status
code or missing defence-in-depth.

| #   | Finding                                                                                                                                                                           | Sev    | Fix                                                                                                                            |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------ |
| 1   | The import-apply worker built its actor with a hard-coded `role: 'OWNER'`, so every apply ran with owner authority whoever confirmed it, even after demotion or deactivation.     | high   | The job carries only `actorId`; `JobActorService` reloads the admin when the job runs and refuses an inactive one.             |
| 2   | Queue payloads were cast (`job.data as …`), never validated. CLAUDE.md requires zod for queue payloads.                                                                           | medium | Strict zod schema per job in `packages/shared/src/jobs.ts`, parsed on enqueue and again in `JobDispatcherService`.             |
| 3   | `POST /totp/setup` while 2FA was on overwrote the secret and cleared `totp_enabled_at`, switching 2FA off. `POST /totp/disable` needed nothing but a session.                     | high   | Setup refused (409) while enabled. Disable requires the current password **and** a TOTP or recovery code, and is rate limited. |
| 4   | A TOTP code could be replayed for its whole ±1-step window, and one challenge accepted unlimited guesses spread across IPs.                                                       | medium | Each code is single-use (`totp_used:*` in Redis, 120 s). A challenge is burned after 5 wrong codes.                            |
| 5   | The per-user session index got its TTL once, at login, while sessions slid forward on use. After 12 h of activity, "log out everywhere" (password change, 2FA reset) missed them. | high   | Every read pushes the index TTL forward. Sessions also get an absolute lifetime: admin 3 days, customer 90 days.               |
| 6   | `PATCH /admin-users/:id/active` read `Boolean(body.isActive)`, so `"false"` activated an account. An owner could deactivate themselves or the last owner.                         | medium | zod body; self-deactivation refused; the last active owner is protected with a row lock, so a race can't remove both.          |
| 7   | "Append-only" audit log was a convention. Any connection could `UPDATE`/`DELETE` it.                                                                                              | medium | Migration `20261205090000_audit_log_append_only`: triggers reject `UPDATE`, `DELETE`, `TRUNCATE`.                              |
| 8   | Audit entries were written after the write's transaction committed. A failed audit insert left a change with no trail.                                                            | medium | `AuditService.record(entry, tx)` joins the write's transaction, in every catalog, media, import and admin-user write.          |
| 9   | Two concurrent "apply" clicks could both queue an import; a duplicate or forged job could apply any run in any state.                                                             | high   | Compare-and-set `PREVIEW_READY → APPLYING`; `apply()` runs only from `APPLYING`; apply jobs get one attempt.                   |
| 10  | A decimal `compare_at_minor`/`cost_minor` became `NULL` and **wiped** the stored value on update; an unknown `status` silently became DRAFT. Rows were hand-validated.            | high   | `importRowSchema` (zod) validates every column; bad cells are error rows; blank cells mean "leave as is".                      |
| 11  | Import writes emitted no per-row domain events and wrote no per-variant audit. An imported price change was invisible to `variant.price_changed` consumers (the M9 feed).         | medium | Each changed row gets its own transaction, audit entry and the events an API edit emits. Unchanged rows aren't written.        |
| 12  | CSV export was open to formula injection (`=HYPERLINK(…)` in a title runs in Excel).                                                                                              | medium | `escapeCsvCell` prefixes `'`; the importer reverses it, so exports still round-trip.                                           |
| 13  | Unhandled `ZodError` (bad query string), Prisma `P2002`/`P2025`, and "no file uploaded" all returned 500.                                                                         | low    | Global `ErrorFilter`: 400 / 409 / 404, and a generic 500 body that never carries internals. Queries go through `ZodQuery`.     |
| 14  | Media upload's `alt`/`folder` fields were unvalidated.                                                                                                                            | low    | `uploadMediaSchema`.                                                                                                           |
| 15  | Media delete removed the bytes before the row; a concurrent attach could leave a product pointing at deleted files. Orphan cleanup was never scheduled and wrote no audit.        | medium | Row first (conditional on "still unused") with its audit entry, bytes after. Cleanup runs daily as `SYSTEM`, audited.          |
| 16  | Audit reads were authorized only by the route guard.                                                                                                                              | low    | `AuditService.list*` take an `Actor` and require `audit:read`.                                                                 |
| 17  | No baseline security headers; `X-Powered-By` advertised Express.                                                                                                                  | low    | `configureApp` sets nosniff, `DENY` framing, `no-referrer`, a `default-src 'none'` CSP; no helmet dependency.                  |
| 18  | The test harness configured the app separately from `main.ts`, so a global filter or header would have gone untested.                                                             | low    | `configureApp()` is shared by `main.ts` and the harness.                                                                       |
| 19  | Test fixtures were unique by `pid + counter`. Windows reuses pids and the test database persists, so runs collided with earlier runs' rows (flaky suites).                        | low    | `RUN_TOKEN` (pid + random bytes) in the harness.                                                                               |

Also fixed in passing: derivative generation re-applies the pixel limit at
decode time (`limitInputPixels`), not only at upload; image detach and reorder
now emit `product.updated`; media alt/folder edits emit `media.updated`;
`.env.example` documents `NODE_ENV`, `PRISMA_LOG_QUERIES`, `S3_PUBLIC_URL`
and `MEDIA_ORPHAN_CLEANUP_HOURS`.

## Shape of the new pieces

| Concern                    | Where                                         | Note                                      |
| -------------------------- | --------------------------------------------- | ----------------------------------------- |
| Job contracts + validation | `packages/shared/src/jobs.ts`                 | `parseJobPayload`, strict schemas         |
| Job routing                | `apps/api/src/jobs/job-dispatcher.service.ts` | `src/worker.ts` is now only BullMQ wiring |
| Who a job acts as          | `apps/api/src/common/job-actor.service.ts`    | M4's sync worker should use this too      |
| CSV row schema, escaping   | `packages/shared/src/schemas/catalog.ts`      | `importRowSchema`, `escapeCsvCell`        |
| HTTP error mapping         | `apps/api/src/common/error.filter.ts`         |                                           |
| App setup (prod and tests) | `apps/api/src/common/configure-app.ts`        | prefix, cookies, filter, headers, CORS    |
| Repeating jobs             | `QueueService.schedule`                       | BullMQ job scheduler, upserted on boot    |

## Properties, and the test that holds each one

| Property                                                                        | Test                                                         |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| An apply job acts with the requester's _current_ role; a demoted one fails      | `apps/api/src/jobs/job-dispatcher.test.ts`                   |
| An apply job for a deactivated requester fails and writes nothing               | `job-dispatcher.test.ts`                                     |
| A payload carrying `role`/`actorEmail` is refused                               | `job-dispatcher.test.ts`, `packages/shared/src/jobs.test.ts` |
| A run nobody confirmed can't be applied; a run can't be applied twice           | `job-dispatcher.test.ts`                                     |
| Of three concurrent confirmations exactly one succeeds                          | `job-dispatcher.test.ts`                                     |
| Starting the worker repeatedly keeps one cleanup schedule                       | `job-dispatcher.test.ts`                                     |
| 2FA can't be re-enrolled (= disabled) with a session alone                      | `apps/api/src/auth/auth-hardening.test.ts`                   |
| Disabling 2FA needs password and code; success revokes every session            | `auth-hardening.test.ts`                                     |
| A TOTP code works once; a challenge dies after 5 wrong codes                    | `auth-hardening.test.ts`                                     |
| "Log out everywhere" finds sessions kept alive past the first TTL               | `auth-hardening.test.ts`                                     |
| A session ends at its absolute lifetime                                         | `auth-hardening.test.ts`                                     |
| `"false"` is a 400; self-deactivation refused; a race can't remove both owners  | `auth-hardening.test.ts`                                     |
| `audit_logs` refuses UPDATE, DELETE, TRUNCATE                                   | `apps/api/src/audit/audit-integrity.test.ts`                 |
| A write whose audit entry fails is rolled back                                  | `audit-integrity.test.ts`                                    |
| A role without `audit:read` is refused at the service too                       | `audit-integrity.test.ts`                                    |
| A decimal compare-at is an error row and doesn't wipe the stored value          | `apps/api/src/catalog/import-hardening.test.ts`              |
| Imported price changes are audited per variant and emit `variant.price_changed` | `import-hardening.test.ts`                                   |
| Unchanged rows are not written or audited                                       | `import-hardening.test.ts`                                   |
| Export neutralises formulas and still round-trips                               | `import-hardening.test.ts`, `import-row.test.ts`             |
| Upload route over HTTP: 201, 403 for a role without `product:write`, 413        | `import-hardening.test.ts`                                   |
| CSV cells: decimals, negatives, blanks, status, size limits                     | `packages/shared/src/schemas/import-row.test.ts`             |
| Bad query → 400; P2002 → 409; P2025 → 404; 500 body leaks nothing               | `apps/api/src/common/boundary.test.ts`                       |
| Security headers on success and error responses; no `X-Powered-By`              | `boundary.test.ts`                                           |
| Orphan cleanup audits as SYSTEM, spares attached and recent assets              | `apps/api/src/media/media-cleanup.test.ts`                   |
| A storage failure can't leave a row pointing at deleted bytes                   | `media-cleanup.test.ts`                                      |

## Decisions worth knowing

- **Orphan media is deleted after 30 days, not 3.** The M3 doc asked for the
  cleanup to be scheduled. Unattached images may be library assets waiting for
  a product, so the default is long and configurable
  (`MEDIA_ORPHAN_CLEANUP_HOURS`, minimum 24). Each deletion is audited and
  can be found under `subjectType=media_asset`.
- **Import apply jobs are not retried.** A failed apply is marked `FAILED`
  and the operator re-uploads. Retries stay on for analysis, which writes
  nothing to the catalog.
- **Session lifetimes:** admin 12 h idle / 3 days absolute; customer 30 days
  idle / 90 days absolute. Change them in `session.service.ts`.
- **Status codes changed:** 2FA setup while enabled is now 409, disable
  without a body is 400, a missing upload file is 400 (was 500).

## For M4

- The supplier-sync worker should resolve its actor with `JobActorService`
  and add its payloads to `JOB_SCHEMAS`; the dispatcher will refuse anything
  else.
- The sync ledger should be append-only the same way `audit_logs` now is
  (a trigger, tested), and every apply should write its ledger rows and audit
  entry in the same transaction as the stock change.
- `importRowSchema` is the pattern for supplier rows: one zod schema per
  supplier mapping profile, error rows rather than failed runs.

## Known gaps, still deferred

- **No CSRF token** (unchanged from M2; still mitigated by `sameSite=lax` and
  JSON-only mutations). The two multipart upload routes are the exception to
  "JSON-only": they rely on `sameSite=lax` alone, which blocks cross-site POSTs
  in every current browser. Revisit if a storefront route ever accepts
  multipart.
- **Password reset and customer email verification** still wait on Resend (M7).
- **The browser cookie's `Max-Age` is the idle TTL from login**, not refreshed
  on use, so a browser admin session effectively lasts 12 h regardless of
  activity. Harmless (stricter than intended); refresh the cookie if that
  becomes annoying.
- **Login emails in debug logs.** `DomainEventsService` logs event payloads at
  debug level, and some carry an email. Not a secret, but personal data; keep
  debug logging off in production or redact when observability lands.
