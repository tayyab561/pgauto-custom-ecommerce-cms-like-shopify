import { z } from 'zod';
import { MAX_LINE_QUANTITY } from '../checkout/rules';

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

export const tagSchema = z
  .string()
  .trim()
  .min(1)
  .max(60)
  .regex(/^[^,]+$/, 'A tag cannot contain a comma');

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

/**
 * Product fields with no defaults. Create adds its defaults on top; update is
 * this made partial. zod applies `.default()` even inside `.partial()`, so a
 * default on a shared field would fill in on every PATCH that omits it —
 * which is how `PATCH {title}` used to reset status to DRAFT and wipe the
 * categories (hardening pass 2, #1).
 */
const productFieldsSchema = z.object({
  title: z.string().trim().min(1).max(200),
  handle: handleSchema.optional(),
  description: z.string().max(20_000).nullish(),
  // Rich text from the admin editor. The API sanitizes it and derives
  // `description` (plain text) from it; when both are sent, the HTML wins.
  descriptionHtml: z.string().max(100_000).nullish(),
  brandId: z.string().trim().min(1).nullish(),
  productType: z.string().trim().min(1).max(100).nullish(),
  vendor: z.string().trim().min(1).max(100).nullish(),
  status: productStatusSchema,
  publishedAt: z.coerce.date().nullish(),
  metaTitle: z.string().trim().max(200).nullish(),
  metaDescription: z.string().trim().max(500).nullish(),
  // Quantity rules (M5): wheels are 4 / 4. The service fills in 1 on create.
  minOrderQuantity: z.number().int().min(1).max(MAX_LINE_QUANTITY).optional(),
  orderQuantityStep: z.number().int().min(1).max(MAX_LINE_QUANTITY).optional(),
  categoryIds: z.array(z.string().trim().min(1)).max(20),
  /** Replaces the product's tags. Case is kept; duplicates (any case) are merged. */
  tags: z.array(tagSchema).max(50),
  /** Replaces the product's manual collections. Smart collections are refused. */
  collectionIds: z.array(z.string().trim().min(1)).max(50),
});

export const createProductSchema = productFieldsSchema.extend({
  status: productStatusSchema.default('DRAFT'),
  categoryIds: productFieldsSchema.shape.categoryIds.default([]),
  tags: productFieldsSchema.shape.tags.default([]),
  collectionIds: productFieldsSchema.shape.collectionIds.default([]),
  optionTypes: z.array(optionTypeSchema).max(3).default([]),
  variants: z.array(variantInputSchema).min(1).max(250),
});
export type CreateProductInput = z.infer<typeof createProductSchema>;

/** Only the fields sent change: no defaults (see productFieldsSchema). */
export const updateProductSchema = productFieldsSchema.partial();
export type UpdateProductInput = z.infer<typeof updateProductSchema>;

export const updateVariantSchema = variantInputSchema.partial().omit({ optionValues: true });
export type UpdateVariantInput = z.infer<typeof updateVariantSchema>;

/**
 * A variant added to an existing product. `optionValues` has one value per
 * option type, in option-type order; a value the type doesn't have yet is
 * added to it (a 33rd dye colour).
 */
export const createVariantSchema = variantInputSchema;
export type CreateVariantInput = z.infer<typeof createVariantSchema>;

/** A new option type; every existing variant gets `defaultValue`. */
export const addOptionTypeSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    defaultValue: z.string().trim().min(1).max(60),
  })
  .strict();
export type AddOptionTypeInput = z.infer<typeof addOptionTypeSchema>;

export const renameOptionTypeSchema = z.object({ name: z.string().trim().min(1).max(60) }).strict();
export const renameOptionValueSchema = z
  .object({ value: z.string().trim().min(1).max(60) })
  .strict();

/** Sets (or clears) the image shown for a variant. */
export const setVariantImageSchema = z
  .object({ mediaAssetId: z.string().trim().min(1).nullable() })
  .strict();
export type SetVariantImageInput = z.infer<typeof setVariantImageSchema>;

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

/** Multipart fields sent alongside an upload. */
export const uploadMediaSchema = updateMediaSchema.strict();
export type UploadMediaInput = z.infer<typeof uploadMediaSchema>;

export const listMediaQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(50),
  search: z.string().trim().max(200).optional(),
  folder: z.string().trim().max(200).optional(),
});
export type ListMediaQuery = z.infer<typeof listMediaQuerySchema>;

// ---------------------------------------------------------------------------
// CSV import rows
// ---------------------------------------------------------------------------

/**
 * A whole-number CSV cell. Spreadsheets hand over strings, so the parse is
 * done here, once, instead of with `Number()` scattered through the importer.
 * A decimal in a `_minor` column almost always means someone exported dollars;
 * it is an error, never a rounding.
 */
function csvInteger(column: string, max: number) {
  return z.string().transform((raw, ctx) => {
    const value = raw.trim();
    if (!/^-?\d+(\.\d+)?$/.test(value)) {
      ctx.addIssue({ code: 'custom', message: `${column} "${value}" is not a number` });
      return z.NEVER;
    }
    if (value.includes('.')) {
      ctx.addIssue({
        code: 'custom',
        message: column.endsWith('_minor')
          ? `${column} "${value}" must be whole minor units (cents), not a decimal`
          : `${column} "${value}" must be a whole number`,
      });
      return z.NEVER;
    }
    const parsed = Number(value);
    if (parsed < 0) {
      ctx.addIssue({ code: 'custom', message: `${column} must not be negative` });
      return z.NEVER;
    }
    if (parsed > max) {
      ctx.addIssue({ code: 'custom', message: `${column} must be at most ${max}` });
      return z.NEVER;
    }
    return parsed;
  });
}

/** Empty or absent cell → undefined ("leave as is"); anything else must parse. */
function optionalCsvInteger(column: string, max: number) {
  return z
    .string()
    .optional()
    .transform((raw) => (raw === undefined || raw.trim() === '' ? undefined : raw))
    .pipe(csvInteger(column, max).optional());
}

function optionalCsvText(max: number) {
  return z
    .string()
    .optional()
    .transform((raw) => (raw === undefined || raw.trim() === '' ? undefined : raw.trim()))
    .pipe(z.string().max(max).optional());
}

/**
 * One CSV import row, after header normalisation. Error messages are what the
 * operator reads in the dry-run report, so they name the column.
 */
export const importRowSchema = z.object({
  sku: z
    .string({ error: 'Missing sku' })
    .trim()
    .min(1, 'Missing sku')
    .max(64, 'sku must be at most 64 characters'),
  title: z
    .string({ error: 'Missing title' })
    .trim()
    .min(1, 'Missing title')
    .max(200, 'title must be at most 200 characters'),
  price_minor: z
    .string({ error: 'Missing price_minor' })
    .refine((raw) => raw.trim() !== '', 'Missing price_minor')
    .pipe(csvInteger('price_minor', 100_000_000)),
  handle: optionalCsvText(96),
  status: optionalCsvText(20)
    .transform((raw) => raw?.toUpperCase())
    .refine(
      (value) => value === undefined || productStatusSchema.safeParse(value).success,
      'status must be DRAFT, ACTIVE or ARCHIVED',
    )
    .transform((value) => value as z.infer<typeof productStatusSchema> | undefined),
  compare_at_minor: optionalCsvInteger('compare_at_minor', 100_000_000),
  cost_minor: optionalCsvInteger('cost_minor', 100_000_000),
  weight_grams: optionalCsvInteger('weight_grams', 1_000_000),
  barcode: optionalCsvText(64),
  gtin: optionalCsvText(64),
  mpn: optionalCsvText(64),
});
export type ImportRow = z.infer<typeof importRowSchema>;

/** Characters that make Excel/Sheets treat a cell as a formula. */
const FORMULA_PREFIX = /^[=+\-@\t\r]/;

/**
 * Neutralises CSV formula injection (OWASP "CSV Injection"). A title such as
 * `=HYPERLINK(...)` would otherwise execute when an operator opens the export
 * in a spreadsheet. Prefixing a single quote makes the cell literal text.
 * Numbers are left alone: a negative number is not text an attacker controls.
 */
export function escapeCsvCell(value: string): string {
  return FORMULA_PREFIX.test(value) ? `'${value}` : value;
}

/** Reverses `escapeCsvCell`, so an exported file imports back unchanged. */
export function unescapeCsvCell(value: string): string {
  return value.startsWith("'") && FORMULA_PREFIX.test(value.slice(1)) ? value.slice(1) : value;
}
