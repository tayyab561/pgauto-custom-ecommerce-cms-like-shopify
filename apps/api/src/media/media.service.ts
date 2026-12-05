import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import {
  type Actor,
  DERIVATIVE_FORMATS,
  DERIVATIVE_WIDTHS,
  JOB_NAMES,
  MAX_IMAGE_DIMENSION,
  QUEUE_NAMES,
  sniffImageMimeType,
  validateUploadBytes,
} from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { StorageService } from '../common/storage.service';
import { QueueService } from '../common/queue.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AuditService } from '../audit/audit.service';

const EXTENSION_BY_MIME: Record<string, string> = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/gif': 'gif',
};

@Injectable()
export class MediaService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly storage: StorageService,
    private readonly queue: QueueService,
    private readonly audit: AuditService,
    private readonly events: DomainEventsService,
  ) {}

  /**
   * Accepts an upload, stores the original, and queues derivative generation.
   *
   * The request does no image processing beyond reading dimensions — resizing
   * happens in the worker (CLAUDE.md: long-running work goes in a queue).
   */
  async upload(
    actor: Actor,
    file: { originalname: string; buffer: Buffer },
    options: { alt?: string; folder?: string } = {},
  ) {
    this.authz.require(actor, 'product:write');

    const failure = validateUploadBytes(file.buffer);
    if (failure) throw new BadRequestException(failure.message);

    // Trust the bytes, not the client's Content-Type or the file extension.
    const mimeType = sniffImageMimeType(file.buffer)!;
    const checksum = createHash('sha256').update(file.buffer).digest('hex');

    // Re-uploading an identical file reuses the asset rather than paying for
    // storage and derivative generation twice.
    const existing = await this.prisma.mediaAsset.findFirst({
      where: { checksum },
      include: { derivatives: true },
    });
    if (existing) return this.present(existing);

    const metadata = await sharp(file.buffer).metadata();
    if (
      (metadata.width ?? 0) > MAX_IMAGE_DIMENSION ||
      (metadata.height ?? 0) > MAX_IMAGE_DIMENSION
    ) {
      throw new BadRequestException(
        `Image exceeds ${MAX_IMAGE_DIMENSION}px on a side — likely a decompression bomb`,
      );
    }

    const extension = EXTENSION_BY_MIME[mimeType] ?? 'bin';
    const storageKey = `originals/${checksum.slice(0, 2)}/${checksum}.${extension}`;
    await this.storage.put(storageKey, file.buffer, mimeType);

    const asset = await this.prisma.mediaAsset.create({
      data: {
        storageKey,
        filename: file.originalname.slice(0, 255),
        mimeType,
        bytes: file.buffer.length,
        width: metadata.width ?? null,
        height: metadata.height ?? null,
        checksum,
        alt: options.alt ?? null,
        folder: options.folder ?? '/',
        status: 'PENDING',
      },
      include: { derivatives: true },
    });

    await this.queue.enqueue(QUEUE_NAMES.media, JOB_NAMES.generateDerivatives, {
      mediaAssetId: asset.id,
    });

    await this.audit.record({
      actor,
      action: 'media.uploaded',
      subjectType: 'media_asset',
      subjectId: asset.id,
      after: { filename: asset.filename, bytes: asset.bytes, mimeType: asset.mimeType },
    });
    this.events.emit('media.uploaded', {
      mediaAssetId: asset.id,
      filename: asset.filename,
      bytes: asset.bytes,
    });

    return this.present(asset);
  }

  /**
   * Generates WebP and AVIF at each responsive width. Runs in the worker.
   *
   * EXIF is stripped by default — sharp only keeps metadata when explicitly
   * asked — which removes GPS coordinates and camera serial numbers that have
   * no business being served to shoppers.
   */
  async generateDerivatives(mediaAssetId: string): Promise<number> {
    const asset = await this.prisma.mediaAsset.findUnique({ where: { id: mediaAssetId } });
    if (!asset) throw new NotFoundException(`Media asset ${mediaAssetId} not found`);

    const original = await this.storage.get(asset.storageKey);
    let created = 0;

    try {
      for (const width of DERIVATIVE_WIDTHS) {
        // Never upscale: a 400px original gains nothing from a 2048px variant.
        if (asset.width && width > asset.width) continue;

        for (const format of DERIVATIVE_FORMATS) {
          const pipeline = sharp(original).resize({ width, withoutEnlargement: true });
          const buffer =
            format === 'webp'
              ? await pipeline.webp({ quality: 82 }).toBuffer()
              : await pipeline.avif({ quality: 60 }).toBuffer();

          const meta = await sharp(buffer).metadata();
          const key = `derivatives/${asset.checksum.slice(0, 2)}/${asset.checksum}-${width}.${format}`;
          await this.storage.put(key, buffer, `image/${format}`);

          await this.prisma.mediaDerivative.upsert({
            where: { mediaAssetId_format_width: { mediaAssetId, format, width } },
            create: {
              mediaAssetId,
              format,
              width: meta.width ?? width,
              height: meta.height ?? 0,
              storageKey: key,
              bytes: buffer.length,
            },
            update: { storageKey: key, bytes: buffer.length, height: meta.height ?? 0 },
          });
          created += 1;
        }
      }

      await this.prisma.mediaAsset.update({
        where: { id: mediaAssetId },
        data: { status: 'READY', failureNote: null },
      });
      this.events.emit('media.derivatives_ready', { mediaAssetId, derivativeCount: created });
      return created;
    } catch (err) {
      // Record why, so a failed asset is diagnosable rather than merely stuck.
      await this.prisma.mediaAsset.update({
        where: { id: mediaAssetId },
        data: { status: 'FAILED', failureNote: String(err).slice(0, 500) },
      });
      throw err;
    }
  }

  async list(
    actor: Actor,
    query: { page: number; perPage: number; search?: string; folder?: string },
  ) {
    this.authz.require(actor, 'product:read');

    const where = {
      ...(query.folder ? { folder: query.folder } : {}),
      ...(query.search
        ? {
            OR: [
              { filename: { contains: query.search, mode: 'insensitive' as const } },
              { alt: { contains: query.search, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };

    const [total, assets] = await this.prisma.$transaction([
      this.prisma.mediaAsset.count({ where }),
      this.prisma.mediaAsset.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip: (query.page - 1) * query.perPage,
        take: query.perPage,
        include: { derivatives: { orderBy: { width: 'asc' } } },
      }),
    ]);

    return {
      items: assets.map((asset) => this.present(asset)),
      page: query.page,
      perPage: query.perPage,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.perPage)),
    };
  }

  async update(actor: Actor, id: string, input: { alt?: string | null; folder?: string }) {
    this.authz.require(actor, 'product:write');

    const before = await this.prisma.mediaAsset.findUnique({ where: { id } });
    if (!before) throw new NotFoundException('Media asset not found');

    const after = await this.prisma.mediaAsset.update({
      where: { id },
      data: {
        ...(input.alt !== undefined ? { alt: input.alt } : {}),
        ...(input.folder !== undefined ? { folder: input.folder } : {}),
      },
      include: { derivatives: true },
    });

    await this.audit.record({
      actor,
      action: 'media.updated',
      subjectType: 'media_asset',
      subjectId: id,
      before: { alt: before.alt, folder: before.folder },
      after: { alt: after.alt, folder: after.folder },
    });

    return this.present(after);
  }

  async remove(actor: Actor, id: string): Promise<void> {
    this.authz.require(actor, 'product:delete');

    const asset = await this.prisma.mediaAsset.findUnique({
      where: { id },
      include: { derivatives: true, usages: true },
    });
    if (!asset) throw new NotFoundException('Media asset not found');
    if (asset.usages.length > 0) {
      throw new BadRequestException(
        `Still used by ${asset.usages.length} product(s). Detach it before deleting.`,
      );
    }

    for (const derivative of asset.derivatives) await this.storage.delete(derivative.storageKey);
    await this.storage.delete(asset.storageKey);
    await this.prisma.mediaAsset.delete({ where: { id } });

    await this.audit.record({
      actor,
      action: 'media.deleted',
      subjectType: 'media_asset',
      subjectId: id,
      before: { filename: asset.filename, storageKey: asset.storageKey },
    });
    this.events.emit('media.deleted', { mediaAssetId: id });
  }

  /**
   * Deletes assets that no product references and that are older than the
   * cutoff. The age check spares an image uploaded seconds ago that the
   * operator has not attached to anything yet.
   */
  async cleanupOrphans(olderThanHours: number, dryRun: boolean) {
    const cutoff = new Date(Date.now() - olderThanHours * 60 * 60 * 1000);
    const orphans = await this.prisma.mediaAsset.findMany({
      where: { usages: { none: {} }, createdAt: { lt: cutoff } },
      include: { derivatives: true },
    });

    if (dryRun) return { deleted: 0, candidates: orphans.map((a) => a.id) };

    for (const asset of orphans) {
      for (const derivative of asset.derivatives) await this.storage.delete(derivative.storageKey);
      await this.storage.delete(asset.storageKey);
      await this.prisma.mediaAsset.delete({ where: { id: asset.id } });
      this.events.emit('media.deleted', { mediaAssetId: asset.id });
    }
    return { deleted: orphans.length, candidates: orphans.map((a) => a.id) };
  }

  /** Admin-only, time-limited link to the untouched original. */
  async signedOriginalUrl(actor: Actor, id: string): Promise<string> {
    this.authz.require(actor, 'product:read');
    const asset = await this.prisma.mediaAsset.findUnique({ where: { id } });
    if (!asset) throw new NotFoundException('Media asset not found');
    return this.storage.signedUrl(asset.storageKey);
  }

  private present(asset: {
    id: string;
    filename: string;
    mimeType: string;
    bytes: number;
    width: number | null;
    height: number | null;
    alt: string | null;
    folder: string;
    status: string;
    createdAt: Date;
    derivatives?: Array<{
      format: string;
      width: number;
      height: number;
      storageKey: string;
      bytes: number;
    }>;
  }) {
    const derivatives = (asset.derivatives ?? []).map((d) => ({
      format: d.format,
      width: d.width,
      height: d.height,
      bytes: d.bytes,
      url: this.storage.publicUrl(d.storageKey),
    }));

    return {
      id: asset.id,
      filename: asset.filename,
      mimeType: asset.mimeType,
      bytes: asset.bytes,
      width: asset.width,
      height: asset.height,
      alt: asset.alt,
      folder: asset.folder,
      status: asset.status,
      createdAt: asset.createdAt,
      derivatives,
      // Originals are never served to the storefront; this is the smallest
      // WebP, which is what a thumbnail should use.
      thumbnailUrl:
        derivatives.filter((d) => d.format === 'webp').sort((a, b) => a.width - b.width)[0]?.url ??
        null,
      srcSet: this.buildSrcSet(derivatives),
    };
  }

  private buildSrcSet(derivatives: Array<{ format: string; width: number; url: string }>) {
    const byFormat: Record<string, string> = {};
    for (const format of DERIVATIVE_FORMATS) {
      const entries = derivatives
        .filter((d) => d.format === format)
        .sort((a, b) => a.width - b.width)
        .map((d) => `${d.url} ${d.width}w`);
      if (entries.length > 0) byFormat[format] = entries.join(', ');
    }
    return byFormat;
  }
}
