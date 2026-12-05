import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Actor } from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { AuditService } from '../audit/audit.service';
import { DomainEventsService } from '../common/domain-events.service';

/** Placement and ordering of media on a product. The bytes live in MediaService. */
@Injectable()
export class ProductImagesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
    private readonly events: DomainEventsService,
  ) {}

  async attach(actor: Actor, productId: string, mediaAssetId: string, variantId?: string | null) {
    this.authz.require(actor, 'product:write');

    const [product, asset] = await Promise.all([
      this.prisma.product.findUnique({ where: { id: productId } }),
      this.prisma.mediaAsset.findUnique({ where: { id: mediaAssetId } }),
    ]);
    if (!product) throw new NotFoundException('Product not found');
    if (!asset) throw new NotFoundException('Media asset not found');

    if (variantId) {
      const variant = await this.prisma.variant.findUnique({ where: { id: variantId } });
      // A variant image must belong to the product it is being pinned to.
      if (!variant || variant.productId !== productId) {
        throw new BadRequestException('That variant does not belong to this product');
      }
    }

    const last = await this.prisma.productImage.findFirst({
      where: { productId },
      orderBy: { position: 'desc' },
      select: { position: true },
    });

    const image = await this.prisma.$transaction(async (tx) => {
      const upserted = await tx.productImage.upsert({
        where: { productId_mediaAssetId: { productId, mediaAssetId } },
        create: {
          productId,
          mediaAssetId,
          variantId: variantId ?? null,
          position: (last?.position ?? -1) + 1,
        },
        update: { variantId: variantId ?? null },
      });
      await this.audit.record(
        {
          actor,
          action: 'product.image_attached',
          subjectType: 'product',
          subjectId: productId,
          after: { mediaAssetId, variantId: variantId ?? null },
        },
        tx,
      );
      return upserted;
    });
    this.events.emit('product.updated', {
      productId,
      handle: product.slug,
      changed: ['images'],
    });

    return image;
  }

  async detach(actor: Actor, productId: string, mediaAssetId: string): Promise<void> {
    this.authz.require(actor, 'product:write');

    const existing = await this.prisma.productImage.findUnique({
      where: { productId_mediaAssetId: { productId, mediaAssetId } },
      include: { product: { select: { slug: true } } },
    });
    if (!existing) throw new NotFoundException('Image is not attached to this product');

    await this.prisma.$transaction(async (tx) => {
      await tx.productImage.delete({ where: { id: existing.id } });
      await this.audit.record(
        {
          actor,
          action: 'product.image_detached',
          subjectType: 'product',
          subjectId: productId,
          before: { mediaAssetId },
        },
        tx,
      );
    });
    this.events.emit('product.updated', {
      productId,
      handle: existing.product.slug,
      changed: ['images'],
    });
  }

  /**
   * Applies a new order. Positions are rewritten in one transaction so a
   * partial failure cannot leave two images claiming the same slot.
   */
  async reorder(actor: Actor, productId: string, mediaAssetIds: string[]) {
    this.authz.require(actor, 'product:write');

    const current = await this.prisma.productImage.findMany({ where: { productId } });
    if (current.length === 0) throw new NotFoundException('Product has no images');

    const known = new Set(current.map((image) => image.mediaAssetId));
    const unknown = mediaAssetIds.filter((id) => !known.has(id));
    if (unknown.length > 0) {
      throw new BadRequestException(`Not attached to this product: ${unknown.join(', ')}`);
    }

    // Any image the caller omitted keeps a stable slot after the listed ones.
    const ordered = [
      ...mediaAssetIds,
      ...current.map((i) => i.mediaAssetId).filter((id) => !mediaAssetIds.includes(id)),
    ];

    const previousOrder = [...current]
      .sort((a, b) => a.position - b.position)
      .map((i) => i.mediaAssetId);

    await this.prisma.$transaction(async (tx) => {
      for (const [position, mediaAssetId] of ordered.entries()) {
        await tx.productImage.update({
          where: { productId_mediaAssetId: { productId, mediaAssetId } },
          data: { position },
        });
      }
      await this.audit.record(
        {
          actor,
          action: 'product.images_reordered',
          subjectType: 'product',
          subjectId: productId,
          before: { order: previousOrder },
          after: { order: ordered },
        },
        tx,
      );
    });

    const product = await this.prisma.product.findUniqueOrThrow({
      where: { id: productId },
      select: { slug: true },
    });
    this.events.emit('product.updated', { productId, handle: product.slug, changed: ['images'] });

    return this.prisma.productImage.findMany({
      where: { productId },
      orderBy: { position: 'asc' },
      include: { mediaAsset: { include: { derivatives: true } } },
    });
  }
}
