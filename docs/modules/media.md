# M3 — Media

Status: complete. Part of M3 alongside [catalog.md](catalog.md).

A deduplicated image library in S3-compatible storage (MinIO in dev). Uploads
are validated by their bytes, originals are kept private, and responsive
WebP/AVIF derivatives are generated in the worker, never in a request.

## Shape

| Concern               | Where                                            | Note                                      |
| --------------------- | ------------------------------------------------ | ----------------------------------------- |
| Type detection        | `packages/shared/src/images.ts`                  | magic bytes; no dependency                |
| Widths and formats    | `packages/shared/src/jobs.ts`                    | `DERIVATIVE_WIDTHS`, `DERIVATIVE_FORMATS` |
| Upload, derivatives   | `apps/api/src/media/media.service.ts`            | sharp                                     |
| Object storage        | `apps/api/src/common/storage.service.ts`         | AWS SDK v3; works against MinIO and S3    |
| Placement on products | `apps/api/src/catalog/product-images.service.ts` | see [catalog.md](catalog.md)              |

## Endpoints

| Method | Route                            | Permission       | Notes                                        |
| ------ | -------------------------------- | ---------------- | -------------------------------------------- |
| GET    | `/api/v1/media`                  | `product:read`   | Paginated; search and folder filters         |
| POST   | `/api/v1/media`                  | `product:write`  | Multipart `file`, max 25 MB; returns PENDING |
| PATCH  | `/api/v1/media/:id`              | `product:write`  | `alt` text and `folder`                      |
| GET    | `/api/v1/media/:id/original-url` | `product:read`   | Signed URL to the original, valid 5 minutes  |
| DELETE | `/api/v1/media/:id`              | `product:delete` | Refused while any product uses it            |

## Upload pipeline

```
POST /media ─► detect type from bytes ─► sha256 ─► seen before? ─► yes: return that asset
                                                      │ no
               read dimensions (≤ 12,000 px a side) ◄─┘
                                                      │
       store originals/ab/<sha256>.<ext>, asset PENDING, audit, queue media.generate-derivatives
                                                      │
       worker: for width in 320/640/1024/1600/2048 (skip any wider than the original)
               × format in webp (q82) / avif (q60) ─► derivatives/ab/<sha256>-<width>.<format>
                                                      │
                                           asset READY (or FAILED with a note)
```

- **The bytes decide the type.** The extension and `Content-Type` are both
  chosen by the uploader. JPEG, PNG, WebP, AVIF and GIF are accepted. SVG is
  refused: it can carry script.
- **Decompression bombs are refused** before any resizing. A small file that
  declares 50,000 × 50,000 pixels would otherwise exhaust memory in the worker.
- **Identical files share one asset**, found by SHA-256, so re-uploading costs
  neither storage nor another round of derivative generation.
- **No upscaling.** A 640 px original gets 320 and 640, not 2048.
- **EXIF is stripped.** sharp drops metadata unless asked to keep it, which
  removes GPS coordinates and camera serials before anything is served.
- **Originals are never served to shoppers.** Admins get a signed URL that
  expires in 5 minutes. Thumbnails use the smallest WebP.
- **A failed asset says why.** The error goes in `failure_note` rather than
  leaving the asset stuck in PENDING.

**Deletion removes the row first, then the bytes.** The row is deleted only
if no product uses it, in one transaction with its audit entry; storage is
cleaned up afterwards, and a storage failure only leaves an orphaned object.

**Orphan cleanup runs daily at 03:30** from the worker (a BullMQ job
scheduler, upserted on boot). It deletes assets unattached for longer than
`MEDIA_ORPHAN_CLEANUP_HOURS` (default 30 days, minimum 24), as the `SYSTEM`
actor, with an audit entry per asset. Added in
[hardening pass 1](hardening-1.md).

Jobs retry 3 times with exponential backoff, which covers a restarting storage
server. The worker processes one job at a time per queue: sharp is CPU-bound,
and running several at once on a small VPS would starve the web process.

## Domain events

| Event                     | Emitted when                 | Payload                             |
| ------------------------- | ---------------------------- | ----------------------------------- |
| `media.uploaded`          | a new asset is stored        | `mediaAssetId`, `filename`, `bytes` |
| `media.derivatives_ready` | the worker finished an asset | `mediaAssetId`, `derivativeCount`   |
| `media.deleted`           | delete, or orphan cleanup    | `mediaAssetId`                      |

## Properties, and the test that holds each one

| Property                                                     | Test                                 |
| ------------------------------------------------------------ | ------------------------------------ |
| A valid image is stored as PENDING with an audit row         | `apps/api/src/media/media.test.ts`   |
| Uploading identical bytes returns the existing asset         | `media.test.ts`                      |
| Non-image bytes are refused, whatever the file is called     | `media.test.ts`                      |
| An image over the dimension limit is refused                 | `media.test.ts`                      |
| Derivatives are WebP and AVIF, never wider than the original | `media.test.ts`                      |
| An asset still attached to a product can't be deleted        | `media.test.ts`                      |
| The original's URL is signed                                 | `media.test.ts`                      |
| Magic-byte detection per format; size and type validation    | `packages/shared/src/images.test.ts` |

## Dev storage image

`minio/minio` can no longer be pulled: MinIO stopped publishing it.
`docker-compose.yml` uses `cgr.dev/chainguard/minio`, the same server built
from source by Chainguard. It has no shell or `curl`, so the compose file has
no health check for it. Check it by hand with:

```bash
curl -i http://localhost:9000/minio/health/live
```

Production uses S3 itself; only `S3_ENDPOINT` and the credentials change.

## Known gaps, deliberately deferred

- **No CDN or public derivative URLs yet.** Serving images to shoppers arrives
  with the storefront in M8.
- **Animated GIFs are flattened** to a single frame in the derivatives.
