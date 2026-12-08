import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@pgautohub/db';
import {
  type Actor,
  type CreateProductInput,
  type ListProductsQuery,
  type UpdateProductInput,
  TooManyVariantsError,
  combinationKey,
  generateCombinations,
  marginMinor,
  marginPercent,
  slugify,
  uniqueSlug,
} from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AuditService } from '../audit/audit.service';
import { StorageService } from '../common/storage.service';
import { descriptionHtmlToText, sanitizeDescriptionHtml } from './rich-text';

/**
 * Product and variant writes. Every mutation: permission check -> transaction
 * -> audit entry -> domain event, following the shape established in M2.
 */
@Injectable()
export class ProductsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
    private readonly events: DomainEventsService,
    private readonly storage: StorageService,
  ) {}

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  /**
   * Paginated product list for the admin table.
   *
   * Everything the list renders is fetched in a bounded number of queries via
   * `include` — Prisma issues one query per relation, not one per row. The
   * query-count test in products.test.ts fails the build if that regresses.
   */
  async list(actor: Actor, query: ListProductsQuery) {
    this.authz.require(actor, 'product:read');

    const where: Prisma.ProductWhereInput = {};
    if (query.status) where.status = query.status;
    if (query.brandId) where.brandId = query.brandId;
    if (query.categoryId) where.categories = { some: { categoryId: query.categoryId } };
    if (query.search) {
      where.OR = [
        { title: { contains: query.search, mode: 'insensitive' } },
        { slug: { contains: query.search, mode: 'insensitive' } },
        { variants: { some: { sku: { contains: query.search, mode: 'insensitive' } } } },
      ];
    }

    const orderBy = this.orderByFor(query.sort);
    const skip = (query.page - 1) * query.perPage;

    const [total, products] = await this.prisma.$transaction([
      this.prisma.product.count({ where }),
      this.prisma.product.findMany({
        where,
        orderBy,
        skip,
        take: query.perPage,
        include: {
          brand: { select: { id: true, name: true } },
          variants: {
            orderBy: { position: 'asc' },
            select: { id: true, sku: true, priceMinor: true, costMinor: true, currency: true },
          },
          images: {
            orderBy: { position: 'asc' },
            take: 1,
            include: { mediaAsset: { include: { derivatives: true } } },
          },
        },
      }),
    ]);

    const stock = this.authz.can(actor, 'inventory:read')
      ? await this.stockByProduct(products.map((p) => p.id))
      : null;

    return {
      items: products.map((product) => ({
        id: product.id,
        title: product.title,
        handle: product.slug,
        status: product.status,
        brand: product.brand,
        productType: product.productType,
        vendor: product.vendor,
        // Units available (on hand minus reserved) across every location, or
        // null when the role can't read inventory.
        availableUnits: stock ? (stock.get(product.id) ?? 0) : null,
        publishedAt: product.publishedAt,
        updatedAt: product.updatedAt,
        variantCount: product.variants.length,
        priceRangeMinor: this.priceRange(product.variants),
        currency: product.variants[0]?.currency ?? 'USD',
        thumbnailKey: product.images[0]?.mediaAsset.derivatives[0]?.storageKey ?? null,
        thumbnailUrl: this.thumbnailUrl(product.images[0]?.mediaAsset.derivatives ?? []),
      })),
      page: query.page,
      perPage: query.perPage,
      total,
      totalPages: Math.max(1, Math.ceil(total / query.perPage)),
    };
  }

  async get(actor: Actor, id: string) {
    this.authz.require(actor, 'product:read');

    const product = await this.prisma.product.findUnique({
      where: { id },
      include: {
        brand: { select: { id: true, name: true } },
        categories: { include: { category: { select: { id: true, name: true } } } },
        tags: { include: { tag: { select: { name: true } } } },
        collections: {
          include: { collection: { select: { id: true, title: true, isSmart: true } } },
        },
        optionTypes: {
          orderBy: { position: 'asc' },
          include: { values: { orderBy: { position: 'asc' } } },
        },
        variants: {
          orderBy: { position: 'asc' },
          include: {
            optionValues: {
              include: { optionValue: { include: { optionType: { select: { position: true } } } } },
            },
          },
        },
        images: {
          orderBy: { position: 'asc' },
          include: { mediaAsset: { include: { derivatives: true } } },
        },
      },
    });
    if (!product) throw new NotFoundException('Product not found');

    return {
      ...product,
      categories: product.categories.map((link) => link.category),
      tags: product.tags.map((link) => link.tag.name).sort((a, b) => a.localeCompare(b)),
      collections: product.collections.map((link) => link.collection),
      images: product.images.map((image) => ({
        id: image.id,
        mediaAssetId: image.mediaAssetId,
        variantId: image.variantId,
        position: image.position,
        alt: image.mediaAsset.alt,
        filename: image.mediaAsset.filename,
        status: image.mediaAsset.status,
        width: image.mediaAsset.width,
        height: image.mediaAsset.height,
        thumbnailUrl: this.thumbnailUrl(image.mediaAsset.derivatives),
      })),
      variants: product.variants.map((variant) => ({
        ...variant,
        // Margin is computed on read and never stored.
        marginMinor: marginMinor(variant.priceMinor, variant.costMinor),
        marginPercent: marginPercent(variant.priceMinor, variant.costMinor),
        // In option-type order, so values line up with `optionTypes`.
        options: [...variant.optionValues]
          .sort((a, b) => a.optionValue.optionType.position - b.optionValue.optionType.position)
          .map((link) => link.optionValue.value),
        imageMediaAssetId:
          product.images.find((image) => image.variantId === variant.id)?.mediaAssetId ?? null,
      })),
    };
  }

  // -------------------------------------------------------------------------
  // Writes
  // -------------------------------------------------------------------------

  async create(actor: Actor, input: CreateProductInput) {
    this.authz.require(actor, 'product:write');

    const handle = await this.resolveHandle(input.handle ?? input.title);
    this.assertVariantsMatchOptions(input);
    await this.assertSkusAreFree(input.variants.map((v) => v.sku));

    const product = await this.prisma.$transaction(async (tx) => {
      const created = await tx.product.create({
        data: {
          title: input.title,
          slug: handle,
          ...this.descriptionData(input),
          brandId: input.brandId ?? null,
          productType: input.productType ?? null,
          vendor: input.vendor ?? null,
          status: input.status,
          publishedAt: input.publishedAt ?? (input.status === 'ACTIVE' ? new Date() : null),
          metaTitle: input.metaTitle ?? null,
          metaDescription: input.metaDescription ?? null,
          minOrderQuantity: input.minOrderQuantity ?? 1,
          orderQuantityStep: input.orderQuantityStep ?? 1,
          categories: { create: input.categoryIds.map((categoryId) => ({ categoryId })) },
        },
      });

      const valueIdByName = await this.createOptionTypes(tx, created.id, input.optionTypes);
      await this.setTags(tx, created.id, input.tags);
      await this.setCollections(tx, created.id, input.collectionIds);

      for (const [index, variant] of input.variants.entries()) {
        await tx.variant.create({
          data: {
            productId: created.id,
            sku: variant.sku,
            barcode: variant.barcode ?? null,
            gtin: variant.gtin ?? null,
            mpn: variant.mpn ?? null,
            priceMinor: variant.priceMinor,
            compareAtMinor: variant.compareAtMinor ?? null,
            costMinor: variant.costMinor ?? null,
            weightGrams: variant.weightGrams ?? null,
            lengthMm: variant.lengthMm ?? null,
            widthMm: variant.widthMm ?? null,
            heightMm: variant.heightMm ?? null,
            position: index,
            optionValues: {
              create: variant.optionValues
                .map((value, typeIndex) => valueIdByName.get(optionKey(typeIndex, value)))
                .filter((id): id is string => Boolean(id))
                .map((optionValueId) => ({ optionValueId })),
            },
            // Every variant is stock-tracked from creation so inventory never
            // has to backfill missing rows (M4 depends on this).
            inventoryItem: { create: {} },
          },
        });
      }

      await this.audit.record(
        {
          actor,
          action: 'product.created',
          subjectType: 'product',
          subjectId: created.id,
          after: { title: created.title, handle: created.slug, status: created.status },
        },
        tx,
      );
      return created;
    });
    this.events.emit('product.created', {
      productId: product.id,
      handle: product.slug,
      variantCount: input.variants.length,
    });

    return this.get(actor, product.id);
  }

  async update(actor: Actor, id: string, input: UpdateProductInput) {
    this.authz.require(actor, 'product:write');

    const before = await this.prisma.product.findUnique({ where: { id } });
    if (!before) throw new NotFoundException('Product not found');

    const data: Prisma.ProductUpdateInput = {};
    if (input.title !== undefined) data.title = input.title;
    Object.assign(data, this.descriptionData(input));
    if (input.productType !== undefined) data.productType = input.productType ?? null;
    if (input.vendor !== undefined) data.vendor = input.vendor ?? null;
    if (input.metaTitle !== undefined) data.metaTitle = input.metaTitle ?? null;
    if (input.metaDescription !== undefined) data.metaDescription = input.metaDescription ?? null;
    if (input.brandId !== undefined) {
      data.brand = input.brandId ? { connect: { id: input.brandId } } : { disconnect: true };
    }
    if (input.handle !== undefined && input.handle !== before.slug) {
      data.slug = await this.resolveHandle(input.handle, id);
    }
    if (input.status !== undefined) {
      data.status = input.status;
      // Publishing stamps a date if none was supplied, so "active" always has
      // a published_at the storefront and feed can filter on.
      if (input.status === 'ACTIVE' && !before.publishedAt && input.publishedAt === undefined) {
        data.publishedAt = new Date();
      }
    }
    if (input.publishedAt !== undefined) data.publishedAt = input.publishedAt ?? null;
    if (input.minOrderQuantity !== undefined) data.minOrderQuantity = input.minOrderQuantity;
    if (input.orderQuantityStep !== undefined) data.orderQuantityStep = input.orderQuantityStep;

    const trackedKeys = [
      'title',
      'slug',
      'description',
      'descriptionHtml',
      'productType',
      'vendor',
      'brandId',
      'status',
      'publishedAt',
      'metaTitle',
      'metaDescription',
      'minOrderQuantity',
      'orderQuantityStep',
    ];

    const { after, changed } = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.product.update({ where: { id }, data });
      const relations: string[] = [];
      if (input.categoryIds !== undefined) {
        await tx.productCategory.deleteMany({ where: { productId: id } });
        await tx.productCategory.createMany({
          data: input.categoryIds.map((categoryId) => ({ productId: id, categoryId })),
        });
        relations.push('categories');
      }
      if (input.tags !== undefined) {
        await this.setTags(tx, id, input.tags);
        relations.push('tags');
      }
      if (input.collectionIds !== undefined) {
        await this.setCollections(tx, id, input.collectionIds);
        relations.push('collections');
      }
      const changed = [...this.changedKeys(before, updated, trackedKeys), ...relations];
      await this.audit.record(
        {
          actor,
          action: 'product.updated',
          subjectType: 'product',
          subjectId: id,
          before: this.pick(before, changed),
          after: this.pick(updated, changed),
        },
        tx,
      );
      return { after: updated, changed };
    });

    this.events.emit('product.updated', { productId: id, handle: after.slug, changed });
    if (before.status !== after.status) {
      this.events.emit('product.status_changed', {
        productId: id,
        from: before.status,
        to: after.status,
      });
    }

    return this.get(actor, id);
  }

  async remove(actor: Actor, id: string): Promise<void> {
    this.authz.require(actor, 'product:delete');

    const product = await this.prisma.product.findUnique({ where: { id } });
    if (!product) throw new NotFoundException('Product not found');

    await this.prisma.$transaction(async (tx) => {
      await tx.product.delete({ where: { id } });
      await this.audit.record(
        {
          actor,
          action: 'product.deleted',
          subjectType: 'product',
          subjectId: id,
          before: { title: product.title, handle: product.slug, status: product.status },
        },
        tx,
      );
    });
    this.events.emit('product.deleted', { productId: id, handle: product.slug });
  }

  // -------------------------------------------------------------------------
  // Helpers
  // -------------------------------------------------------------------------

  /** Free handle for a title, excluding the product being renamed. */
  private async resolveHandle(desired: string, excludeProductId?: string): Promise<string> {
    const base = slugify(desired);
    if (!base) throw new BadRequestException('Could not derive a handle from that title');

    const clashes = await this.prisma.product.findMany({
      where: {
        slug: { startsWith: base },
        ...(excludeProductId ? { id: { not: excludeProductId } } : {}),
      },
      select: { slug: true },
    });
    return uniqueSlug(
      base,
      clashes.map((row) => row.slug),
    );
  }

  private async assertSkusAreFree(skus: string[]): Promise<void> {
    const duplicatesInPayload = skus.filter((sku, i) => skus.indexOf(sku) !== i);
    if (duplicatesInPayload.length > 0) {
      throw new BadRequestException(
        `Duplicate SKUs in request: ${[...new Set(duplicatesInPayload)].join(', ')}`,
      );
    }

    const taken = await this.prisma.variant.findMany({
      where: { sku: { in: skus } },
      select: { sku: true },
    });
    if (taken.length > 0) {
      throw new BadRequestException(`SKUs already in use: ${taken.map((v) => v.sku).join(', ')}`);
    }
  }

  /**
   * A variant must carry exactly one value per declared option type, and every
   * value must be one the option type declares. Without this a product can end
   * up with variants that no option combination can select.
   */
  private assertVariantsMatchOptions(input: CreateProductInput): void {
    if (input.optionTypes.length === 0) return;

    try {
      const combinations = generateCombinations(input.optionTypes);
      const valid = new Set(combinations.map((c) => c.key));

      for (const variant of input.variants) {
        if (variant.optionValues.length !== input.optionTypes.length) {
          throw new BadRequestException(
            `Variant ${variant.sku} must specify one value for each of the ${input.optionTypes.length} option types`,
          );
        }
        // Must build the key the same way generateCombinations does; a
        // hand-rolled join here silently rejected every multi-option product.
        if (!valid.has(combinationKey(variant.optionValues))) {
          throw new BadRequestException(
            `Variant ${variant.sku} uses option values that are not declared on this product`,
          );
        }
      }
    } catch (err) {
      if (err instanceof TooManyVariantsError) throw new BadRequestException(err.message);
      throw err;
    }
  }

  private async createOptionTypes(
    tx: Prisma.TransactionClient,
    productId: string,
    optionTypes: CreateProductInput['optionTypes'],
  ): Promise<Map<string, string>> {
    // Keyed by option type and value: two types may share a value name.
    const valueIdByName = new Map<string, string>();

    for (const [typeIndex, optionType] of optionTypes.entries()) {
      const created = await tx.productOptionType.create({
        data: {
          productId,
          name: optionType.name,
          position: typeIndex,
          values: {
            create: optionType.values.map((value, valueIndex) => ({
              value,
              position: valueIndex,
            })),
          },
        },
        include: { values: true },
      });
      for (const value of created.values)
        valueIdByName.set(optionKey(typeIndex, value.value), value.id);
    }

    return valueIdByName;
  }

  /**
   * `descriptionHtml` wins when sent: it is sanitized and the plain-text
   * `description` is derived from it. A plain `description` alone (the CSV
   * import, older clients) clears the HTML, so the two never disagree.
   */
  private descriptionData(input: {
    description?: string | null;
    descriptionHtml?: string | null;
  }): { description?: string | null; descriptionHtml?: string | null } {
    if (input.descriptionHtml !== undefined) {
      const html = input.descriptionHtml ? sanitizeDescriptionHtml(input.descriptionHtml) : '';
      const text = html ? descriptionHtmlToText(html) : '';
      return { descriptionHtml: html || null, description: text || null };
    }
    if (input.description !== undefined) {
      return { description: input.description ?? null, descriptionHtml: null };
    }
    return {};
  }

  /** Replaces a product's tags, reusing existing tags whatever their case. */
  private async setTags(
    tx: Prisma.TransactionClient,
    productId: string,
    names: string[],
  ): Promise<void> {
    const wanted = new Map<string, string>();
    for (const name of names) {
      const key = name.trim().toLowerCase();
      if (key && !wanted.has(key)) wanted.set(key, name.trim());
    }
    await tx.productTag.deleteMany({ where: { productId } });
    if (wanted.size === 0) return;

    const existing = await tx.tag.findMany({
      where: {
        OR: [...wanted.values()].map((name) => ({
          name: { equals: name, mode: 'insensitive' as const },
        })),
      },
      select: { id: true, name: true },
    });
    const idByKey = new Map(existing.map((tag) => [tag.name.toLowerCase(), tag.id]));
    const missing = [...wanted.entries()]
      .filter(([key]) => !idByKey.has(key))
      .map(([, name]) => name);
    if (missing.length > 0) {
      await tx.tag.createMany({ data: missing.map((name) => ({ name })), skipDuplicates: true });
      const created = await tx.tag.findMany({
        where: { name: { in: missing } },
        select: { id: true, name: true },
      });
      for (const tag of created) idByKey.set(tag.name.toLowerCase(), tag.id);
    }
    await tx.productTag.createMany({
      data: [...wanted.keys()]
        .map((key) => idByKey.get(key))
        .filter((tagId): tagId is string => Boolean(tagId))
        .map((tagId) => ({ productId, tagId })),
      skipDuplicates: true,
    });
  }

  /**
   * Replaces a product's manual collections. Smart collections fill
   * themselves from rules, so a product can't be put in one by hand. A
   * collection the product stays in keeps its position; a new one puts the
   * product last.
   */
  private async setCollections(
    tx: Prisma.TransactionClient,
    productId: string,
    collectionIds: string[],
  ): Promise<void> {
    const ids = [...new Set(collectionIds)];
    if (ids.length > 0) {
      const found = await tx.collection.findMany({
        where: { id: { in: ids } },
        select: { id: true, isSmart: true },
      });
      if (found.length !== ids.length) throw new BadRequestException('A collection does not exist');
      if (found.some((c) => c.isSmart)) {
        throw new BadRequestException('Smart collections are filled by their rules, not by hand');
      }
    }
    // Smart collections' members come from their rules (materialized by a
    // job), so a save from the editor must not remove the product from them.
    await tx.collectionProduct.deleteMany({
      where: { productId, collectionId: { notIn: ids }, collection: { isSmart: false } },
    });
    const kept = await tx.collectionProduct.findMany({
      where: { productId },
      select: { collectionId: true },
    });
    const keptIds = new Set(kept.map((k) => k.collectionId));
    const added = ids.filter((id) => !keptIds.has(id));
    if (added.length === 0) return;
    const last = await tx.collectionProduct.groupBy({
      by: ['collectionId'],
      where: { collectionId: { in: added } },
      _max: { position: true },
    });
    const maxBy = new Map(last.map((row) => [row.collectionId, row._max.position ?? -1]));
    await tx.collectionProduct.createMany({
      data: added.map((collectionId) => ({
        collectionId,
        productId,
        position: (maxBy.get(collectionId) ?? -1) + 1,
      })),
    });
  }

  /** Available units per product across all locations, in one query. */
  private async stockByProduct(productIds: string[]): Promise<Map<string, number>> {
    if (productIds.length === 0) return new Map();
    const rows = await this.prisma.$queryRaw<
      Array<{ product_id: string; available: bigint | number }>
    >`
      SELECT v.product_id, COALESCE(SUM(GREATEST(l.on_hand - l.reserved, 0)), 0) AS available
      FROM inventory_levels l
      JOIN inventory_items i ON i.id = l.inventory_item_id
      JOIN variants v ON v.id = i.variant_id
      WHERE v.product_id = ANY(${productIds})
      GROUP BY v.product_id`;
    return new Map(rows.map((row) => [row.product_id, Number(row.available)]));
  }

  /** The smallest derivative at least 200 px wide (else the largest), for admin thumbnails. */
  private thumbnailUrl(
    derivatives: Array<{ storageKey: string; width: number; format: string }>,
  ): string | null {
    if (derivatives.length === 0) return null;
    const sorted = [...derivatives].sort((a, b) => a.width - b.width);
    const pick = sorted.find((d) => d.width >= 200) ?? sorted[sorted.length - 1]!;
    return this.storage.publicUrl(pick.storageKey);
  }

  private orderByFor(sort: ListProductsQuery['sort']): Prisma.ProductOrderByWithRelationInput {
    const descending = sort.startsWith('-');
    const field = descending ? sort.slice(1) : sort;
    return { [field]: descending ? 'desc' : 'asc' } as Prisma.ProductOrderByWithRelationInput;
  }

  private priceRange(
    variants: Array<{ priceMinor: number }>,
  ): { minMinor: number; maxMinor: number } | null {
    if (variants.length === 0) return null;
    const prices = variants.map((v) => v.priceMinor);
    return { minMinor: Math.min(...prices), maxMinor: Math.max(...prices) };
  }

  private changedKeys<T extends Record<string, unknown>>(
    before: T,
    after: T,
    keys: string[],
  ): string[] {
    return keys.filter((key) => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
  }

  private pick<T extends Record<string, unknown>>(
    source: T,
    keys: string[],
  ): Record<string, unknown> {
    return Object.fromEntries(keys.map((key) => [key, source[key]]));
  }
}

function optionKey(typeIndex: number, value: string): string {
  return `${typeIndex}\u0000${value}`;
}
