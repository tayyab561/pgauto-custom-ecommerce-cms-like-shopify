import {
  createProductSchema,
  createVariantSchema,
  tagSchema,
  updateProductSchema,
  updateVariantSchema,
  type CreateProductInput,
  type CreateVariantInput,
  type UpdateProductInput,
  type UpdateVariantInput,
} from '@pgautohub/shared/browser';
import type { FieldErrors } from './api';
import {
  fromLocalDateTimeInput,
  moneyInput,
  optionalText,
  readMoney,
  readOptionalInt,
  readOptionalMoney,
  toLocalDateTimeInput,
  zodErrors,
  type Parsed,
} from './form-values';

export type ProductStatus = 'DRAFT' | 'ACTIVE' | 'ARCHIVED';

export interface ProductFields {
  title: string;
  handle: string;
  /** Rich text from the editor. The API sanitizes it and derives the plain text. */
  descriptionHtml: string;
  brandId: string;
  productType: string;
  vendor: string;
  tags: string[];
  collectionIds: string[];
  status: ProductStatus;
  publishedAt: string;
  metaTitle: string;
  metaDescription: string;
  minOrderQuantity: string;
  orderQuantityStep: string;
  categoryIds: string[];
}

export interface VariantFields {
  sku: string;
  price: string;
  compareAt: string;
  cost: string;
  weightGrams: string;
  lengthMm: string;
  widthMm: string;
  heightMm: string;
  barcode: string;
  gtin: string;
  mpn: string;
  /** One value per option type, in option-type order. */
  optionValues: string[];
}

export interface OptionTypeFields {
  name: string;
  /** Comma-separated, as typed. */
  values: string;
}

export const emptyProductFields = (): ProductFields => ({
  title: '',
  handle: '',
  descriptionHtml: '',
  brandId: '',
  productType: '',
  vendor: '',
  tags: [],
  collectionIds: [],
  status: 'DRAFT',
  publishedAt: '',
  metaTitle: '',
  metaDescription: '',
  minOrderQuantity: '',
  orderQuantityStep: '',
  categoryIds: [],
});

export const emptyVariantFields = (optionCount = 0): VariantFields => ({
  sku: '',
  price: '',
  compareAt: '',
  cost: '',
  weightGrams: '',
  lengthMm: '',
  widthMm: '',
  heightMm: '',
  barcode: '',
  gtin: '',
  mpn: '',
  optionValues: Array.from({ length: optionCount }, () => ''),
});

export function splitOptionValues(raw: string): string[] {
  const seen = new Set<string>();
  const values: string[] = [];
  for (const part of raw.split(',')) {
    const value = part.trim();
    if (value && !seen.has(value)) {
      seen.add(value);
      values.push(value);
    }
  }
  return values;
}

/** Every combination of the option values, in declaration order (the variant matrix). */
export function optionCombinations(optionTypes: OptionTypeFields[]): string[][] {
  return optionTypes.reduce<string[][]>(
    (rows, type) => rows.flatMap((row) => splitOptionValues(type.values).map((v) => [...row, v])),
    [[]],
  );
}

function readProductFields(fields: ProductFields, errors: FieldErrors) {
  return {
    title: fields.title.trim(),
    ...(fields.handle.trim() ? { handle: fields.handle.trim() } : {}),
    descriptionHtml: isBlankHtml(fields.descriptionHtml) ? null : fields.descriptionHtml.trim(),
    brandId: optionalText(fields.brandId),
    productType: optionalText(fields.productType),
    vendor: optionalText(fields.vendor),
    tags: fields.tags,
    collectionIds: fields.collectionIds,
    status: fields.status,
    publishedAt: fromLocalDateTimeInput(fields.publishedAt, 'publishedAt', errors),
    metaTitle: optionalText(fields.metaTitle),
    metaDescription: optionalText(fields.metaDescription),
    ...quantityRule(fields, errors),
    categoryIds: fields.categoryIds,
  };
}

function quantityRule(fields: ProductFields, errors: FieldErrors) {
  const min = readOptionalInt(fields.minOrderQuantity, 'minOrderQuantity', errors);
  const step = readOptionalInt(fields.orderQuantityStep, 'orderQuantityStep', errors);
  return {
    ...(min !== null ? { minOrderQuantity: min } : {}),
    ...(step !== null ? { orderQuantityStep: step } : {}),
  };
}

function readVariant(variant: VariantFields, prefix: string, errors: FieldErrors) {
  return {
    sku: variant.sku.trim(),
    priceMinor: readMoney(variant.price, `${prefix}priceMinor`, errors),
    compareAtMinor: readOptionalMoney(variant.compareAt, `${prefix}compareAtMinor`, errors),
    costMinor: readOptionalMoney(variant.cost, `${prefix}costMinor`, errors),
    weightGrams: readOptionalInt(variant.weightGrams, `${prefix}weightGrams`, errors),
    lengthMm: readOptionalInt(variant.lengthMm, `${prefix}lengthMm`, errors),
    widthMm: readOptionalInt(variant.widthMm, `${prefix}widthMm`, errors),
    heightMm: readOptionalInt(variant.heightMm, `${prefix}heightMm`, errors),
    barcode: optionalText(variant.barcode),
    gtin: optionalText(variant.gtin),
    mpn: optionalText(variant.mpn),
  };
}

/** The POST /products body, or field errors keyed like the API's (e.g. `variants.0.sku`). */
export function toCreatePayload(
  fields: ProductFields,
  optionTypes: OptionTypeFields[],
  variants: VariantFields[],
): Parsed<CreateProductInput> {
  const errors: FieldErrors = {};
  const types = optionTypes
    .filter((t) => t.name.trim() || t.values.trim())
    .map((t) => ({ name: t.name.trim(), values: splitOptionValues(t.values) }));

  const body = {
    ...readProductFields(fields, errors),
    optionTypes: types,
    variants: variants.map((variant, i) => ({
      ...readVariant(variant, `variants.${i}.`, errors),
      optionValues: variant.optionValues.slice(0, types.length).map((v) => v.trim()),
    })),
  };

  const parsed = createProductSchema.safeParse(body);
  const schemaErrors = parsed.success ? {} : zodErrors(parsed.error.issues);
  const all = { ...schemaErrors, ...errors };
  if (Object.keys(all).length > 0 || !parsed.success) return { ok: false, errors: all };
  return { ok: true, value: parsed.data };
}

/** The PATCH /products/:id body: every product field, so the form is the record. */
export function toUpdatePayload(fields: ProductFields): Parsed<UpdateProductInput> {
  const errors: FieldErrors = {};
  const body = readProductFields(fields, errors);
  const parsed = updateProductSchema.safeParse(body);
  const all = { ...(parsed.success ? {} : zodErrors(parsed.error.issues)), ...errors };
  if (Object.keys(all).length > 0 || !parsed.success) return { ok: false, errors: all };
  return { ok: true, value: parsed.data };
}

/** The PATCH /variants/:id body. */
export function toVariantUpdatePayload(variant: VariantFields): Parsed<UpdateVariantInput> {
  const errors: FieldErrors = {};
  const parsed = updateVariantSchema.safeParse(readVariant(variant, '', errors));
  const all = { ...(parsed.success ? {} : zodErrors(parsed.error.issues)), ...errors };
  if (Object.keys(all).length > 0 || !parsed.success) return { ok: false, errors: all };
  return { ok: true, value: parsed.data };
}

/** One row of the variants table: the fields edited inline. */
export interface QuickVariantFields {
  sku: string;
  price: string;
  compareAt: string;
}

export function quickFieldsOf(variant: VariantRecord): QuickVariantFields {
  return {
    sku: variant.sku,
    price: moneyInput(variant.priceMinor),
    compareAt: moneyInput(variant.compareAtMinor),
  };
}

/** The PATCH /variants/:id body for an inline table edit: only SKU and prices. */
export function toQuickVariantPayload(row: QuickVariantFields): Parsed<UpdateVariantInput> {
  const errors: FieldErrors = {};
  const body = {
    sku: row.sku.trim(),
    priceMinor: readMoney(row.price, 'priceMinor', errors),
    compareAtMinor: readOptionalMoney(row.compareAt, 'compareAtMinor', errors),
  };
  const parsed = updateVariantSchema.safeParse(body);
  const all = { ...(parsed.success ? {} : zodErrors(parsed.error.issues)), ...errors };
  if (Object.keys(all).length > 0 || !parsed.success) return { ok: false, errors: all };
  return { ok: true, value: parsed.data };
}

/** The POST /products/:id/variants body: one value per option type, in order. */
export function toAddVariantPayload(
  variant: VariantFields,
  optionCount: number,
): Parsed<CreateVariantInput> {
  const errors: FieldErrors = {};
  const optionValues = variant.optionValues.slice(0, optionCount).map((v) => v.trim());
  optionValues.forEach((value, i) => {
    if (!value) errors[`optionValues.${i}`] = 'Required.';
  });
  const parsed = createVariantSchema.safeParse({
    ...readVariant(variant, '', errors),
    optionValues,
  });
  const all = { ...(parsed.success ? {} : zodErrors(parsed.error.issues)), ...errors };
  if (Object.keys(all).length > 0 || !parsed.success) return { ok: false, errors: all };
  return { ok: true, value: parsed.data };
}

// ---------------------------------------------------------------------------
// Rich text, tags and the search preview
// ---------------------------------------------------------------------------

const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => ENTITIES[c]!);
}

/** A plain-text description (CSV import, older products) as paragraphs for the editor. */
export function plainTextToHtml(text: string): string {
  return text
    .split(/\n\s*\n/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => `<p>${escapeHtml(block).replace(/\n/g, '<br>')}</p>`)
    .join('');
}

/** Visible text of editor HTML, for "is it empty?" and the search preview. Not a sanitizer. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(br|\/p|\/h[1-6]|\/li|\/blockquote|\/tr)\b[^>]*>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
    .trim();
}

/** An editor left with `<p><br></p>` is empty, not a description. */
export function isBlankHtml(html: string): boolean {
  return htmlToText(html) === '';
}

/**
 * Adds typed tags (comma-separated) to a list: trimmed, and a tag already
 * there in any case is not added twice (the API merges them the same way).
 * Returns the error for the first tag the API would refuse.
 */
export function addTags(existing: string[], raw: string): { tags: string[]; error: string | null } {
  const tags = [...existing];
  const seen = new Set(existing.map((t) => t.toLowerCase()));
  for (const part of raw.split(',')) {
    const tag = part.trim();
    if (!tag) continue;
    const parsed = tagSchema.safeParse(tag);
    if (!parsed.success)
      return { tags: existing, error: parsed.error.issues[0]?.message ?? 'Invalid tag.' };
    if (seen.has(tag.toLowerCase())) continue;
    if (tags.length >= 50) return { tags: existing, error: 'A product can have at most 50 tags.' };
    seen.add(tag.toLowerCase());
    tags.push(tag);
  }
  return { tags, error: null };
}

/** How the product page shows up in search results, as the storefront renders it. */
export function searchPreview(fields: ProductFields, siteUrl: string) {
  const title = fields.metaTitle.trim() || fields.title.trim() || 'Product title';
  const text = fields.metaDescription.trim() || htmlToText(fields.descriptionHtml);
  const description = text.length > 160 ? `${text.slice(0, 157).trimEnd()}…` : text;
  const handle = fields.handle.trim() || 'product-handle';
  return {
    title: title.length > 70 ? `${title.slice(0, 67).trimEnd()}…` : title,
    description,
    url: `${siteUrl.replace(/\/+$/, '')}/products/${handle}`,
  };
}

/** What GET /products/:id returns, as far as the forms need it. */
export interface ProductRecord {
  id: string;
  title: string;
  slug: string;
  description: string | null;
  descriptionHtml: string | null;
  brandId: string | null;
  productType: string | null;
  vendor: string | null;
  tags: string[];
  collections: Array<{ id: string; title: string; isSmart: boolean }>;
  images: ProductImageRecord[];
  status: ProductStatus;
  publishedAt: string | null;
  metaTitle: string | null;
  metaDescription: string | null;
  minOrderQuantity: number;
  orderQuantityStep: number;
  categories: Array<{ id: string; name: string }>;
  optionTypes: Array<{ id: string; name: string; values: Array<{ id: string; value: string }> }>;
  variants: VariantRecord[];
}

export interface ProductImageRecord {
  id: string;
  mediaAssetId: string;
  variantId: string | null;
  position: number;
  alt: string | null;
  filename: string;
  status: string;
  width: number | null;
  height: number | null;
  thumbnailUrl: string | null;
}

export interface VariantRecord {
  id: string;
  sku: string;
  priceMinor: number;
  compareAtMinor: number | null;
  costMinor: number | null;
  currency: string;
  weightGrams: number | null;
  lengthMm?: number | null;
  widthMm?: number | null;
  heightMm?: number | null;
  barcode: string | null;
  gtin: string | null;
  mpn: string | null;
  imageMediaAssetId?: string | null;
  marginMinor: number | null;
  marginPercent: number | null;
  options: string[];
}

export function productToFields(product: ProductRecord): ProductFields {
  return {
    title: product.title,
    handle: product.slug,
    descriptionHtml: product.descriptionHtml ?? plainTextToHtml(product.description ?? ''),
    brandId: product.brandId ?? '',
    productType: product.productType ?? '',
    vendor: product.vendor ?? '',
    tags: product.tags ?? [],
    // Smart collections fill themselves from rules; only manual ones are set here.
    collectionIds: (product.collections ?? []).filter((c) => !c.isSmart).map((c) => c.id),
    status: product.status,
    publishedAt: toLocalDateTimeInput(product.publishedAt),
    metaTitle: product.metaTitle ?? '',
    metaDescription: product.metaDescription ?? '',
    minOrderQuantity: String(product.minOrderQuantity),
    orderQuantityStep: String(product.orderQuantityStep),
    categoryIds: product.categories.map((c) => c.id),
  };
}

export function variantToFields(variant: VariantRecord): VariantFields {
  return {
    sku: variant.sku,
    price: moneyInput(variant.priceMinor),
    compareAt: moneyInput(variant.compareAtMinor),
    cost: moneyInput(variant.costMinor),
    weightGrams: intInput(variant.weightGrams),
    lengthMm: intInput(variant.lengthMm),
    widthMm: intInput(variant.widthMm),
    heightMm: intInput(variant.heightMm),
    barcode: variant.barcode ?? '',
    gtin: variant.gtin ?? '',
    mpn: variant.mpn ?? '',
    optionValues: variant.options,
  };
}

function intInput(value: number | null | undefined): string {
  return value === null || value === undefined ? '' : String(value);
}
