import { z } from 'zod';

/** Boundary validation for catalog routes (CLAUDE.md: zod at every boundary). */

export const productStatusSchema = z.enum(['DRAFT', 'ACTIVE', 'ARCHIVED']);

const moneyMinorSchema = z
  .number()
  .int('Money must be whole minor units — no fractional cents')
  .nonnegative()
  .max(100_000_000);

export const handleSchema = z
  .string()
  .trim()
  .min(1)
  .max(96)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Handle may contain lowercase letters, digits and hyphens');

export const optionTypeSchema = z.object({
  name: z.string().trim().min(1).max(60),
  values: z.array(z.string().trim().min(1).max(60)).min(1).max(50),
});

export const variantInputSchema = z.object({
  sku: z.string().trim().min(1).max(64),
  barcode: z.string().trim().max(64).nullish(),
  gtin: z.string().trim().max(64).nullish(),
  mpn: z.string().trim().max(64).nullish(),
  priceMinor: moneyMinorSchema,
  compareAtMinor: moneyMinorSchema.nullish(),
  costMinor: moneyMinorSchema.nullish(),
  weightGrams: z.number().int().nonnegative().max(1_000_000).nullish(),
  lengthMm: z.number().int().nonnegative().max(100_000).nullish(),
  widthMm: z.number().int().nonnegative().max(100_000).nullish(),
  heightMm: z.number().int().nonnegative().max(100_000).nullish(),
  optionValues: z.array(z.string().trim().min(1)).default([]),
});
export type VariantInput = z.infer<typeof variantInputSchema>;

export const createProductSchema = z.object({
  title: z.string().trim().min(1).max(200),
  handle: handleSchema.optional(),
  description: z.string().max(20_000).nullish(),
  brandId: z.string().trim().min(1).nullish(),
  status: productStatusSchema.default('DRAFT'),
  publishedAt: z.coerce.date().nullish(),
  metaTitle: z.string().trim().max(200).nullish(),
  metaDescription: z.string().trim().max(500).nullish(),
  categoryIds: z.array(z.string().trim().min(1)).max(20).default([]),
  optionTypes: z.array(optionTypeSchema).max(3).default([]),
  variants: z.array(variantInputSchema).min(1).max(250),
});
export type CreateProductInput = z.infer<typeof createProductSchema>;

export const updateProductSchema = createProductSchema
  .omit({ variants: true, optionTypes: true })
  .partial();
export type UpdateProductInput = z.infer<typeof updateProductSchema>;

export const updateVariantSchema = variantInputSchema.partial().omit({ optionValues: true });
export type UpdateVariantInput = z.infer<typeof updateVariantSchema>;

export const listProductsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  // Capped so a client cannot ask for the whole catalog in one query.
  perPage: z.coerce.number().int().min(1).max(100).default(25),
  search: z.string().trim().max(200).optional(),
  status: productStatusSchema.optional(),
  brandId: z.string().trim().min(1).optional(),
  categoryId: z.string().trim().min(1).optional(),
  sort: z
    .enum(['title', '-title', 'createdAt', '-createdAt', 'updatedAt', '-updatedAt'])
    .default('-updatedAt'),
});
export type ListProductsQuery = z.infer<typeof listProductsQuerySchema>;

export const reorderImagesSchema = z.object({
  mediaAssetIds: z.array(z.string().trim().min(1)).max(50),
});

export const attachImageSchema = z.object({
  mediaAssetId: z.string().trim().min(1),
  variantId: z.string().trim().min(1).nullish(),
});

export const updateMediaSchema = z.object({
  alt: z.string().trim().max(500).nullish(),
  folder: z
    .string()
    .trim()
    .max(200)
    .regex(/^\/(?:[a-z0-9-]+\/)*$/, 'Folder must look like /wheels/ or /')
    .optional(),
});

export const listMediaQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(50),
  search: z.string().trim().max(200).optional(),
  folder: z.string().trim().max(200).optional(),
});
