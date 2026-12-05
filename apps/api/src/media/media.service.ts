import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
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
  systemActor,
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
  private readonly logger = new Logger(MediaService.name);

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

    const asset = await this.prisma.$transaction(async (tx) => {
      const created = await tx.mediaAsset.create({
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
      await this.audit.record(
        {
          actor,
          action: 'media.uploaded',
          subjectType: 'media_asset',
          subjectId: created.id,
          after: { filename: created.filename, bytes: created.bytes, mimeType: created.mimeType },
        },
        tx,
      );
      return created;
    });

    // Queued after commit, so the worker can never look for a row that a
    // rolled-back transaction never wrote.
    await this.queue.enqueue(QUEUE_NAMES.media, JOB_NAMES.generateDerivatives, {
      mediaAssetId: asset.id,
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
          const pipeline = sharp(original, {
            // Re-checked at decode time, not just at upload: the original in
            // storage is the input here, whatever wrote it.
            limitInputPixels: MAX_IMAGE_DIMENSION * MAX_IMAGE_DIMENSION,
          }).resize({ width, withoutEnlargement: true });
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

    const after = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.mediaAsset.update({
        where: { id },
        data: {
          ...(input.alt !== undefined ? { alt: input.alt } : {}),
          ...(input.folder !== undefined ? { folder: input.folder } : {}),
        },
        include: { derivatives: true },
      });
      await this.audit.record(
        {
          actor,
          action: 'media.updated',
          subjectType: 'media_asset',
          subjectId: id,
          before: { alt: before.alt, folder: before.folder },
          after: { alt: updated.alt, folder: updated.folder },
        },
        tx,
      );
      return updated;
    });
    this.events.emit('media.updated', { mediaAssetId: id });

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

    const deleted = await this.deleteIfUnused(actor, asset);
    if (!deleted) {
      throw new BadRequestException('Still used by a product. Detach it before deleting.');
    }
  }

  /**
   * Deletes assets that no product references and that are older than the
   * cutoff. The age check spares an image uploaded recently that the operator
   * has not attached to anything yet. Runs daily from the worker as SYSTEM,
   * and every deletion is audited like a manual one.
   */
  async cleanupOrphans(olderThanHours: number, dryRun: boolean) {
    const cutoff = new Date(Date.now() - olderThanHours * 60 * 60 * 1000);
    const orphans = await this.prisma.mediaAsset.findMany({
      where: { usages: { none: {} }, createdAt: { lt: cutoff } },
      include: { derivatives: true },
    });

    if (dryRun) return { deleted: 0, candidates: orphans.map((a) => a.id) };

    const actor = systemActor('media-orphan-cleanup');
    const deleted: string[] = [];
    for (const asset of orphans) {
      // An asset attached since the scan is skipped, not deleted.
      if (await this.deleteIfUnused(actor, asset)) deleted.push(asset.id);
    }
    return { deleted: deleted.length, candidates: orphans.map((a) => a.id) };
  }

  /**
   * The row goes first, conditionally and with its audit entry in one
   * transaction; the bytes go after. The other order could delete files out
   * from under an asset that a concurrent attach had just put on a product.
   */
  private async deleteIfUnused(
    actor: Actor,
    asset: {
      id: string;
      filename: string;
      storageKey: string;
      derivatives: Array<{ storageKey: string }>;
    },
  ): Promise<boolean> {
    const removed = await this.prisma.$transaction(async (tx) => {
      const result = await tx.mediaAsset.deleteMany({
        where: { id: asset.id, usages: { none: {} } },
      });
      if (result.count === 0) return false;
      await this.audit.record(
        {
          actor,
          action: 'media.deleted',
          subjectType: 'media_asset',
          subjectId: asset.id,
          before: { filename: asset.filename, storageKey: asset.storageKey },
        },
        tx,
      );
      return true;
    });
    if (!removed) return false;

    for (const key of [...asset.derivatives.map((d) => d.storageKey), asset.storageKey]) {
      try {
        await this.storage.delete(key);
      } catch (err) {
        // The row is gone; a leftover object costs storage, nothing else.
        this.logger.warn(`Could not delete ${key} for media ${asset.id}: ${String(err)}`);
      }
    }
    this.events.emit('media.deleted', { mediaAssetId: asset.id });
    return true;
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
