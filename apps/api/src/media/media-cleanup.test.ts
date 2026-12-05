import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import sharp from 'sharp';
import type { Actor } from '@pgautohub/shared';
import { createAdmin, createHarness, createSeededVariant, type Harness } from '../../test/harness';
import { MediaService } from './media.service';
import { ProductImagesService } from '../catalog/product-images.service';
import { StorageService } from '../common/storage.service';

/**
 * Hardening pass 1 — media deletion (deferred from M3). Orphan cleanup is
 * audited like a manual delete, never removes an attached image, and the row
 * is removed before the bytes so storage can never be emptied under a live
 * asset.
 */

let h: Harness;
let media: MediaService;
let actor: Actor;
/**
 * Random pixels, so no upload dedupes onto an asset from another test or an
 * earlier run (the test database persists).
 */
async function png(): Promise<Buffer> {
  const raw = Buffer.from(
    Array.from({ length: 16 * 16 * 3 }, () => Math.floor(Math.random() * 256)),
  );
  return sharp(raw, { raw: { width: 16, height: 16, channels: 3 } })
    .png()
    .toBuffer();
}

/** Uploads an asset and back-dates it so it looks abandoned. */
async function oldAsset(daysOld: number) {
  const asset = await media.upload(actor, { originalname: 'old.png', buffer: await png() });
  await h.prisma.mediaAsset.update({
    where: { id: asset.id },
    data: { createdAt: new Date(Date.now() - daysOld * 24 * 60 * 60 * 1000) },
  });
  return asset;
}

beforeAll(async () => {
  h = await createHarness();
  media = h.app.get(MediaService);
  const owner = await createAdmin(h.prisma, 'OWNER');
  actor = { type: 'ADMIN', id: owner.id, email: owner.email, role: 'OWNER' };
});

afterAll(async () => {
  await h.close();
});

describe('orphan cleanup', () => {
  it('deletes old unattached assets and audits each as SYSTEM', async () => {
    const orphan = await oldAsset(40);
    const result = await media.cleanupOrphans(30 * 24, false);

    expect(result.candidates).toContain(orphan.id);
    expect(await h.prisma.mediaAsset.findUnique({ where: { id: orphan.id } })).toBeNull();
    const audit = await h.prisma.auditLog.findFirstOrThrow({
      where: { subjectType: 'media_asset', subjectId: orphan.id, action: 'media.deleted' },
    });
    expect(audit.actorType).toBe('SYSTEM');
    expect(audit.actorEmail).toBe('system:media-orphan-cleanup');
  });

  it('spares attached and recent assets', async () => {
    const attached = await oldAsset(40);
    const variant = await createSeededVariant(h.prisma);
    await h.app.get(ProductImagesService).attach(actor, variant.productId, attached.id);
    const recent = await oldAsset(2);

    const result = await media.cleanupOrphans(30 * 24, false);
    expect(result.candidates).not.toContain(attached.id);
    expect(result.candidates).not.toContain(recent.id);
    expect(await h.prisma.mediaAsset.findUnique({ where: { id: attached.id } })).not.toBeNull();
    expect(await h.prisma.mediaAsset.findUnique({ where: { id: recent.id } })).not.toBeNull();
  });

  it('writes nothing on a dry run', async () => {
    const orphan = await oldAsset(40);
    const result = await media.cleanupOrphans(30 * 24, true);
    expect(result.candidates).toContain(orphan.id);
    expect(result.deleted).toBe(0);
    expect(await h.prisma.mediaAsset.findUnique({ where: { id: orphan.id } })).not.toBeNull();
    await media.remove(actor, orphan.id);
  });
});

describe('delete ordering', () => {
  it('removes the row even if storage fails, and never the other way round', async () => {
    const asset = await media.upload(actor, { originalname: 'x.png', buffer: await png() });
    const storage = h.app.get(StorageService);
    const spy = vi.spyOn(storage, 'delete').mockRejectedValue(new Error('storage down'));
    try {
      await media.remove(actor, asset.id);
    } finally {
      spy.mockRestore();
    }
    expect(await h.prisma.mediaAsset.findUnique({ where: { id: asset.id } })).toBeNull();
    expect(
      await h.prisma.auditLog.count({
        where: { subjectType: 'media_asset', subjectId: asset.id, action: 'media.deleted' },
      }),
    ).toBe(1);
  });

  it('touches no bytes when the asset is still attached', async () => {
    const asset = await media.upload(actor, { originalname: 'y.png', buffer: await png() });
    const variant = await createSeededVariant(h.prisma);
    await h.app.get(ProductImagesService).attach(actor, variant.productId, asset.id);
    const storage = h.app.get(StorageService);
    const spy = vi.spyOn(storage, 'delete');
    try {
      await expect(media.remove(actor, asset.id)).rejects.toThrow(/Still used/);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
