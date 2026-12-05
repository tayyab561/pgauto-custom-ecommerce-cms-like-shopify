import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import sharp from 'sharp';
import { MAX_IMAGE_DIMENSION, type Actor } from '@pgautohub/shared';
import {
  createAdmin,
  createHarness,
  resetTestRedis,
  type Harness,
  RUN_TOKEN,
} from '../../test/harness';
import { MediaService } from './media.service';
import { ProductImagesService } from '../catalog/product-images.service';

/**
 * M3 exit criteria for media: uploads are validated by their bytes (not the
 * client's claims), oversized images are refused before decoding, identical
 * files are stored once, derivatives are generated without upscaling, and an
 * image still in use cannot be deleted out from under a product.
 */

let h: Harness;
let media: MediaService;
let productImages: ProductImagesService;
let actor: Actor;

let seed = 0;
/** A real, decodable PNG. A fresh seed gives distinct bytes (and checksum). */
async function png(width: number, height: number): Promise<Buffer> {
  seed += 1;
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: seed % 256, g: (seed * 7) % 256, b: (seed * 13) % 256 },
    },
  })
    .png()
    .toBuffer();
}

beforeAll(async () => {
  h = await createHarness();
  await resetTestRedis(h.redis);
  media = h.app.get(MediaService);
  productImages = h.app.get(ProductImagesService);
  const owner = await createAdmin(h.prisma, 'OWNER');
  actor = { type: 'ADMIN', id: owner.id, email: owner.email, role: 'OWNER' };
});

afterAll(async () => {
  await h.close();
});

describe('upload', () => {
  it('stores a valid image as a pending asset and audits it', async () => {
    const asset = await media.upload(actor, {
      originalname: 'wheel.png',
      buffer: await png(64, 64),
    });

    expect(asset.status).toBe('PENDING');
    expect(asset.mimeType).toBe('image/png');
    expect(asset.width).toBe(64);

    const audit = await h.prisma.auditLog.findFirst({
      where: { subjectType: 'media_asset', subjectId: asset.id, action: 'media.uploaded' },
    });
    expect(audit).not.toBeNull();
  });

  it('reuses the existing asset when the identical file is uploaded again', async () => {
    const bytes = await png(80, 80);
    const first = await media.upload(actor, { originalname: 'a.png', buffer: bytes });
    const second = await media.upload(actor, { originalname: 'b.png', buffer: bytes });
    expect(second.id).toBe(first.id);
  });

  it('rejects content that is not an image, whatever its name', async () => {
    await expect(
      media.upload(actor, {
        originalname: 'innocent.png',
        buffer: Buffer.from('this is not an image'),
      }),
    ).rejects.toThrow();
  });

  it('refuses an image wider than the decompression-bomb limit', async () => {
    const huge = await png(MAX_IMAGE_DIMENSION + 1, 1);
    await expect(media.upload(actor, { originalname: 'bomb.png', buffer: huge })).rejects.toThrow(
      /decompression bomb/i,
    );
  });
});

describe('derivative generation', () => {
  it('generates WebP and AVIF at each width up to the original, never upscaling', async () => {
    const asset = await media.upload(actor, {
      originalname: 'derive.png',
      buffer: await png(640, 480),
    });

    const created = await media.generateDerivatives(asset.id);

    // Widths <= 640 are 320 and 640; two formats each.
    expect(created).toBe(4);

    const derivatives = await h.prisma.mediaDerivative.findMany({
      where: { mediaAssetId: asset.id },
    });
    expect(derivatives.every((d) => d.width <= 640)).toBe(true);
    expect(new Set(derivatives.map((d) => d.format))).toEqual(new Set(['webp', 'avif']));

    const ready = await h.prisma.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } });
    expect(ready.status).toBe('READY');
  });
});

describe('deletion', () => {
  it('refuses to delete an image still attached to a product', async () => {
    const asset = await media.upload(actor, {
      originalname: 'used.png',
      buffer: await png(50, 50),
    });
    const product = await h.prisma.product.create({
      data: {
        title: `Media Host ${seed}`,
        slug: `media-host-${RUN_TOKEN}-${seed}`,
        status: 'DRAFT',
      },
    });
    await productImages.attach(actor, product.id, asset.id);

    await expect(media.remove(actor, asset.id)).rejects.toThrow(/still used/i);

    await productImages.detach(actor, product.id, asset.id);
    await media.remove(actor, asset.id);
    expect(await h.prisma.mediaAsset.findUnique({ where: { id: asset.id } })).toBeNull();
  });
});

describe('signed original URL', () => {
  it('returns a time-limited URL for the original', async () => {
    const asset = await media.upload(actor, {
      originalname: 'sign.png',
      buffer: await png(40, 40),
    });
    const url = await media.signedOriginalUrl(actor, asset.id);
    expect(url).toMatch(/^https?:\/\//);
    expect(url).toMatch(/X-Amz-Signature=/);
  });
});
