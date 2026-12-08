import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@pgautohub/db';
import {
  combinationKey,
  type Actor,
  type AddOptionTypeInput,
  type CreateVariantInput,
} from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AuditService } from '../audit/audit.service';
import { ProductsService } from './products.service';

type Tx = Prisma.TransactionClient;

const MAX_OPTION_TYPES = 3;
const MAX_VARIANTS = 250;

/**
 * Changing a product's variants and options after it was created: add or
 * delete a variant, add, rename or remove an option type, rename an option
 * value, and pick a variant's image.
 *
 * Every write locks the product row first, so two edits of the same product
 * can't both pass the "combination is free" check. The invariants kept:
 * - each variant has exactly one value per option type;
 * - no two variants share a combination of values;
 * - a product always has at least one variant;
 * - a variant with stock on hand or held for a checkout can't be deleted
 *   (stock first goes to zero through an inventory adjustment, which is
 *   ledgered; deleting it here would make units vanish off the books).
 */
@Injectable()
export class ProductVariantsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly audit: AuditService,
    private readonly events: DomainEventsService,
    private readonly products: ProductsService,
  ) {}

  async createVariant(actor: Actor, productId: string, input: CreateVariantInput) {
    this.authz.require(actor, 'product:write');

    const variant = await this.prisma.$transaction(async (tx) => {
      await this.lockProduct(tx, productId);
      const shape = await this.loadShape(tx, productId);

      if (shape.variants.length >= MAX_VARIANTS) {
        throw new BadRequestException(`A product can have at most ${MAX_VARIANTS} variants`);
      }
      if (input.optionValues.length !== shape.optionTypes.length) {
        throw new BadRequestException(
          shape.optionTypes.length === 0
            ? 'This product has no options, so a variant takes no option values'
            : `Give one value for each option: ${shape.optionTypes.map((t) => t.name).join(', ')}`,
        );
      }
      if (shape.optionTypes.length === 0 && shape.variants.length > 0) {
        throw new BadRequestException(
          'This product has no options: add an option first, so the variants can be told apart',
        );
      }
      const key = combinationKey(input.optionValues);
      if (shape.variants.some((v) => v.key === key)) {
        throw new ConflictException({
          message: 'A variant with these option values already exists',
          code: 'VARIANT_EXISTS',
        });
      }
      if (await tx.variant.findUnique({ where: { sku: input.sku }, select: { id: true } })) {
        throw new ConflictException({
          message: `SKU ${input.sku} is already in use`,
          code: 'SKU_TAKEN',
        });
      }

      const optionValueIds: string[] = [];
      for (const [index, type] of shape.optionTypes.entries()) {
        const value = input.optionValues[index]!;
        const existing = type.values.find((v) => v.value === value);
        if (existing) {
          optionValueIds.push(existing.id);
        } else {
          const created = await tx.productOptionValue.create({
            data: {
              optionTypeId: type.id,
              value,
              position: Math.max(-1, ...type.values.map((v) => v.position)) + 1,
            },
          });
          optionValueIds.push(created.id);
        }
      }

      const created = await tx.variant.create({
        data: {
          productId,
          sku: input.sku,
          barcode: input.barcode ?? null,
          gtin: input.gtin ?? null,
          mpn: input.mpn ?? null,
          priceMinor: input.priceMinor,
          compareAtMinor: input.compareAtMinor ?? null,
          costMinor: input.costMinor ?? null,
          weightGrams: input.weightGrams ?? null,
          lengthMm: input.lengthMm ?? null,
          widthMm: input.widthMm ?? null,
          heightMm: input.heightMm ?? null,
          position: Math.max(-1, ...shape.variants.map((v) => v.position)) + 1,
          optionValues: { create: optionValueIds.map((optionValueId) => ({ optionValueId })) },
          // Stock-tracked from creation, like variants made with the product.
          inventoryItem: { create: {} },
        },
      });

      await this.audit.record(
        {
          actor,
          action: 'variant.created',
          subjectType: 'variant',
          subjectId: created.id,
          after: {
            productId,
            sku: created.sku,
            priceMinor: created.priceMinor,
            options: input.optionValues,
          },
        },
        tx,
      );
      return created;
    });

    this.events.emit('variant.created', { variantId: variant.id, productId, sku: variant.sku });
    return this.products.get(actor, productId);
  }

  async deleteVariant(actor: Actor, variantId: string): Promise<void> {
    this.authz.require(actor, 'product:write');

    const deleted = await this.prisma.$transaction(async (tx) => {
      const variant = await tx.variant.findUnique({
        where: { id: variantId },
        select: { id: true, sku: true, productId: true, priceMinor: true },
      });
      if (!variant) throw new NotFoundException('Variant not found');
      await this.lockProduct(tx, variant.productId);

      const siblings = await tx.variant.count({ where: { productId: variant.productId } });
      if (siblings <= 1) {
        throw new ConflictException({
          message: 'A product needs at least one variant. Delete or archive the product instead.',
          code: 'LAST_VARIANT',
        });
      }

      // Locked so a checkout can't reserve this stock between the check and the delete.
      const stocked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT l.id FROM inventory_levels l
        JOIN inventory_items i ON i.id = l.inventory_item_id
        WHERE i.variant_id = ${variantId} AND (l.on_hand <> 0 OR l.reserved <> 0)
        FOR UPDATE OF l`;
      if (stocked.length > 0) {
        throw new ConflictException({
          message:
            'This variant has stock on hand or held for a checkout. Adjust its stock to 0 first, so the change is in the inventory ledger.',
          code: 'VARIANT_HAS_STOCK',
        });
      }

      // Cascades: option links, inventory item and levels, cart lines, the
      // availability snapshot. Order lines keep their SKU/title snapshot
      // (variant_id becomes null); the ledger keeps its rows (no FK).
      await tx.variant.delete({ where: { id: variantId } });
      await this.pruneUnusedValues(tx, variant.productId);

      await this.audit.record(
        {
          actor,
          action: 'variant.deleted',
          subjectType: 'variant',
          subjectId: variantId,
          before: {
            productId: variant.productId,
            sku: variant.sku,
            priceMinor: variant.priceMinor,
          },
        },
        tx,
      );
      return variant;
    });

    this.events.emit('variant.deleted', {
      variantId,
      productId: deleted.productId,
      sku: deleted.sku,
    });
  }

  async addOptionType(actor: Actor, productId: string, input: AddOptionTypeInput) {
    this.authz.require(actor, 'product:write');

    await this.prisma.$transaction(async (tx) => {
      await this.lockProduct(tx, productId);
      const shape = await this.loadShape(tx, productId);
      if (shape.optionTypes.length >= MAX_OPTION_TYPES) {
        throw new BadRequestException(`A product can have at most ${MAX_OPTION_TYPES} options`);
      }
      if (shape.optionTypes.some((t) => t.name.toLowerCase() === input.name.toLowerCase())) {
        throw new ConflictException({
          message: `This product already has an option "${input.name}"`,
          code: 'OPTION_EXISTS',
        });
      }

      const type = await tx.productOptionType.create({
        data: {
          productId,
          name: input.name,
          position: Math.max(-1, ...shape.optionTypes.map((t) => t.position)) + 1,
          values: { create: { value: input.defaultValue, position: 0 } },
        },
        include: { values: true },
      });
      const valueId = type.values[0]!.id;
      await tx.variantOptionValue.createMany({
        data: shape.variants.map((v) => ({ variantId: v.id, optionValueId: valueId })),
      });

      await this.audit.record(
        {
          actor,
          action: 'product.option_added',
          subjectType: 'product',
          subjectId: productId,
          after: { option: input.name, defaultValue: input.defaultValue },
        },
        tx,
      );
    });

    return this.optionsChanged(actor, productId);
  }

  async renameOptionType(actor: Actor, productId: string, optionTypeId: string, name: string) {
    this.authz.require(actor, 'product:write');

    await this.prisma.$transaction(async (tx) => {
      await this.lockProduct(tx, productId);
      const type = await tx.productOptionType.findFirst({ where: { id: optionTypeId, productId } });
      if (!type) throw new NotFoundException('Option not found');
      const clash = await tx.productOptionType.findFirst({
        where: {
          productId,
          id: { not: optionTypeId },
          name: { equals: name, mode: 'insensitive' },
        },
      });
      if (clash)
        throw new ConflictException({
          message: `This product already has an option "${name}"`,
          code: 'OPTION_EXISTS',
        });

      await tx.productOptionType.update({ where: { id: optionTypeId }, data: { name } });
      await this.audit.record(
        {
          actor,
          action: 'product.option_renamed',
          subjectType: 'product',
          subjectId: productId,
          before: { option: type.name },
          after: { option: name },
        },
        tx,
      );
    });

    return this.optionsChanged(actor, productId);
  }

  /**
   * Removes an option type. Allowed only while the variants stay distinct
   * without it (for example a "Size" with one value left).
   */
  async removeOptionType(actor: Actor, productId: string, optionTypeId: string) {
    this.authz.require(actor, 'product:write');

    await this.prisma.$transaction(async (tx) => {
      await this.lockProduct(tx, productId);
      const shape = await this.loadShape(tx, productId);
      const index = shape.optionTypes.findIndex((t) => t.id === optionTypeId);
      if (index < 0) throw new NotFoundException('Option not found');

      const remaining = shape.variants.map((v) =>
        combinationKey(v.values.filter((_, i) => i !== index)),
      );
      if (new Set(remaining).size !== remaining.length) {
        throw new ConflictException({
          message:
            'Some variants would become identical without this option. Delete the extra variants first.',
          code: 'OPTION_IN_USE',
        });
      }

      const type = shape.optionTypes[index]!;
      // Cascades to its values and their links to variants.
      await tx.productOptionType.delete({ where: { id: optionTypeId } });
      for (const [position, other] of shape.optionTypes
        .filter((t) => t.id !== optionTypeId)
        .entries()) {
        await tx.productOptionType.update({ where: { id: other.id }, data: { position } });
      }

      await this.audit.record(
        {
          actor,
          action: 'product.option_removed',
          subjectType: 'product',
          subjectId: productId,
          before: { option: type.name, values: type.values.map((v) => v.value) },
        },
        tx,
      );
    });

    return this.optionsChanged(actor, productId);
  }

  async renameOptionValue(actor: Actor, productId: string, optionValueId: string, value: string) {
    this.authz.require(actor, 'product:write');

    await this.prisma.$transaction(async (tx) => {
      await this.lockProduct(tx, productId);
      const current = await tx.productOptionValue.findFirst({
        where: { id: optionValueId, optionType: { productId } },
        include: { optionType: { select: { name: true } } },
      });
      if (!current) throw new NotFoundException('Option value not found');
      const clash = await tx.productOptionValue.findFirst({
        where: { optionTypeId: current.optionTypeId, id: { not: optionValueId }, value },
      });
      if (clash) {
        throw new ConflictException({
          message: `${current.optionType.name} already has the value "${value}"`,
          code: 'OPTION_VALUE_EXISTS',
        });
      }

      await tx.productOptionValue.update({ where: { id: optionValueId }, data: { value } });
      await this.audit.record(
        {
          actor,
          action: 'product.option_value_renamed',
          subjectType: 'product',
          subjectId: productId,
          before: { option: current.optionType.name, value: current.value },
          after: { option: current.optionType.name, value },
        },
        tx,
      );
    });

    return this.optionsChanged(actor, productId);
  }

  /** Shows one of the product's images for this variant (or none). */
  async setVariantImage(actor: Actor, variantId: string, mediaAssetId: string | null) {
    this.authz.require(actor, 'product:write');

    const productId = await this.prisma.$transaction(async (tx) => {
      const variant = await tx.variant.findUnique({
        where: { id: variantId },
        select: { productId: true, sku: true },
      });
      if (!variant) throw new NotFoundException('Variant not found');
      await this.lockProduct(tx, variant.productId);

      if (mediaAssetId) {
        const image = await tx.productImage.findUnique({
          where: { productId_mediaAssetId: { productId: variant.productId, mediaAssetId } },
        });
        if (!image)
          throw new BadRequestException(
            'That image is not on this product. Add it to the product first.',
          );
      }
      await tx.productImage.updateMany({ where: { variantId }, data: { variantId: null } });
      if (mediaAssetId) {
        await tx.productImage.update({
          where: { productId_mediaAssetId: { productId: variant.productId, mediaAssetId } },
          data: { variantId },
        });
      }

      await this.audit.record(
        {
          actor,
          action: 'variant.image_set',
          subjectType: 'variant',
          subjectId: variantId,
          after: { sku: variant.sku, mediaAssetId },
        },
        tx,
      );
      return variant.productId;
    });

    const product = await this.prisma.product.findUniqueOrThrow({
      where: { id: productId },
      select: { slug: true },
    });
    this.events.emit('product.updated', { productId, handle: product.slug, changed: ['images'] });
    return this.products.get(actor, productId);
  }

  // -------------------------------------------------------------------------

  private async lockProduct(tx: Tx, productId: string): Promise<void> {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM products WHERE id = ${productId} FOR UPDATE`;
    if (rows.length === 0) throw new NotFoundException('Product not found');
  }

  /** Option types (ordered) and each variant's values in option-type order. */
  private async loadShape(tx: Tx, productId: string) {
    const [optionTypes, variants] = await Promise.all([
      tx.productOptionType.findMany({
        where: { productId },
        orderBy: { position: 'asc' },
        include: { values: { orderBy: { position: 'asc' } } },
      }),
      tx.variant.findMany({
        where: { productId },
        orderBy: { position: 'asc' },
        select: {
          id: true,
          position: true,
          optionValues: {
            select: { optionValue: { select: { value: true, optionTypeId: true } } },
          },
        },
      }),
    ]);
    const order = new Map(optionTypes.map((t, i) => [t.id, i]));
    return {
      optionTypes,
      variants: variants.map((v) => {
        const values = [...v.optionValues]
          .sort(
            (a, b) =>
              (order.get(a.optionValue.optionTypeId) ?? 0) -
              (order.get(b.optionValue.optionTypeId) ?? 0),
          )
          .map((link) => link.optionValue.value);
        return { id: v.id, position: v.position, values, key: combinationKey(values) };
      }),
    };
  }

  /** Drops option values no variant uses any more (left after a delete). */
  private async pruneUnusedValues(tx: Tx, productId: string): Promise<void> {
    await tx.productOptionValue.deleteMany({
      where: { optionType: { productId }, variants: { none: {} } },
    });
  }

  private async optionsChanged(actor: Actor, productId: string) {
    const product = await this.prisma.product.findUniqueOrThrow({
      where: { id: productId },
      select: { slug: true },
    });
    this.events.emit('product.updated', { productId, handle: product.slug, changed: ['options'] });
    return this.products.get(actor, productId);
  }
}
