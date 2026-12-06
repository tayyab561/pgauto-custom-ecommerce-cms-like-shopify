import { z } from 'zod';
import { changeBasisPoints, toDecimalString, money } from '../money';
import { gmcAvailability, type AvailabilityStatus } from '../inventory/availability';
import { offerPackSize, offerPrice, offerUrl } from '../storefront/offer';

/**
 * Google Merchant Center product feed (M9), as pure functions:
 *
 *   buildGmcItem        — one variant + its availability snapshot → one feed item
 *   renderGmcXml        — items → RSS 2.0 with the `g:` namespace
 *   diffGmcItems        — the published feed vs a new one
 *   detectFeedAnomalies — what halts publishing, and what only warns
 *
 * The API (apps/api/src/feeds) gathers the inputs and runs these in a queued
 * job. Price and availability come only from the snapshot that
 * `AvailabilityService.forVariants` returns — the same row the product page
 * and its JSON-LD render — and go through the same `offerPrice`/`offerUrl`
 * helpers as the JSON-LD offer. That is how the feed and the landing page are
 * kept from disagreeing (the mismatch that once suspended the store).
 *
 * Nothing internal is ever put in an item: no cost, supplier, warehouse or
 * stock count. An item is built from an explicit allowlist of fields.
 */

export const GMC_NAMESPACE = 'http://base.google.com/ns/1.0';

/** Merchant Center limits (Google's product data specification). */
export const GMC_LIMITS = {
  id: 50,
  title: 150,
  description: 5000,
  additionalImages: 10,
  productType: 750,
  brand: 70,
  mpn: 70,
} as const;

export const gmcItemSchema = z
  .object({
    id: z.string().min(1).max(GMC_LIMITS.id),
    itemGroupId: z.string().min(1).max(GMC_LIMITS.id).nullable(),
    title: z.string().min(1).max(GMC_LIMITS.title),
    description: z.string().min(1).max(GMC_LIMITS.description),
    link: z.string().url(),
    imageLink: z.string().url(),
    additionalImageLinks: z.array(z.string().url()).max(GMC_LIMITS.additionalImages),
    availability: z.enum(['in_stock', 'out_of_stock']),
    /** Price of the advertised quantity (one set for wheels), minor units. */
    priceMinor: z.number().int().positive(),
    currency: z.string().length(3),
    /** Merchant-defined multipack size; null for single items. */
    multipack: z.number().int().min(2).nullable(),
    brand: z.string().min(1).max(GMC_LIMITS.brand).nullable(),
    gtin: z.string().min(1).nullable(),
    mpn: z.string().min(1).max(GMC_LIMITS.mpn).nullable(),
    identifierExists: z.boolean(),
    condition: z.literal('new'),
    productType: z.string().min(1).max(GMC_LIMITS.productType).nullable(),
  })
  .strict();
export type GmcItem = z.infer<typeof gmcItemSchema>;

/** The published item list as stored next to the XML (S3 is a boundary: parsed on read). */
export const gmcItemListSchema = z.array(gmcItemSchema);

export interface GmcItemSource {
  /** Absolute storefront origin, e.g. https://www.example.com (no trailing slash). */
  siteUrl: string;
  product: {
    id: string;
    slug: string;
    title: string;
    description: string | null;
    brand: string | null;
    /** Category trail, root first ("Wheels > Alloy"); null when uncategorised. */
    productType: string | null;
    variantCount: number;
  };
  variant: {
    id: string;
    sku: string;
    gtin: string | null;
    mpn: string | null;
    /** "17x8 / Gloss Black"; null when the product has no options. */
    optionLabel: string | null;
  };
  /** From AvailabilityService.forVariants, untouched. */
  snapshot: {
    status: AvailabilityStatus;
    priceMinor: number;
    currency: string;
    minQuantity: number;
  };
  /** Absolute image URLs, best first. */
  images: string[];
}

export const GMC_ISSUE_CODES = [
  'missing_image',
  'invalid_link',
  'invalid_price',
  'id_too_long',
  'unsupported_currency',
  'missing_title',
  'title_truncated',
  'description_missing',
  'description_truncated',
  'no_identifiers',
  'no_brand',
  'invalid_gtin',
] as const;
export type GmcIssueCode = (typeof GMC_ISSUE_CODES)[number];

export interface GmcIssue {
  /** The variant SKU (the item id). */
  sku: string;
  severity: 'error' | 'warning';
  code: GmcIssueCode;
}

export type GmcBuildResult =
  /** UNAVAILABLE: no offer anywhere, so no item — not an error. */
  | { kind: 'not_offered' }
  /** Has an error: left out of the feed and reported. */
  | { kind: 'excluded'; issues: GmcIssue[] }
  | { kind: 'item'; item: GmcItem; issues: GmcIssue[] };

/** This store sells in the US only (ADR 0002). */
const FEED_CURRENCY = 'USD';

/**
 * One variant → one item, or the reason there is none. Errors exclude the
 * item; warnings are fixed up (truncated, defaulted) and reported.
 */
export function buildGmcItem(
  source: GmcItemSource,
  options: { requireHttps?: boolean } = {},
): GmcBuildResult {
  const availability = gmcAvailability(source.snapshot.status);
  if (availability === null) return { kind: 'not_offered' };

  const sku = source.variant.sku;
  const issues: GmcIssue[] = [];
  const issue = (severity: GmcIssue['severity'], code: GmcIssueCode) =>
    issues.push({ sku, severity, code });

  const pack = offerPackSize(source.snapshot);
  const price = offerPrice(source.snapshot);
  const link = offerUrl(
    `${source.siteUrl}/products/${encodeURIComponent(source.product.slug)}`,
    source.variant.id,
    source.product.variantCount,
  );

  if (sku.length > GMC_LIMITS.id) issue('error', 'id_too_long');
  if (!isWebUrl(link, options.requireHttps)) issue('error', 'invalid_link');
  if (price.amountMinor <= 0) issue('error', 'invalid_price');
  if (price.currency !== FEED_CURRENCY) issue('error', 'unsupported_currency');
  const images = source.images.filter((url) => isWebUrl(url, options.requireHttps));
  if (images.length === 0) issue('error', 'missing_image');

  // Title: the variant's options make each item distinct (Google asks for
  // them), and a set says so, because the price is for the set.
  let title = clean(source.product.title);
  if (source.product.variantCount > 1 && source.variant.optionLabel) {
    title = `${title} - ${clean(source.variant.optionLabel)}`;
  }
  if (pack > 1 && !/\bset of\b/i.test(title)) title = `${title} (Set of ${pack})`;
  if (clean(source.product.title).length === 0) issue('error', 'missing_title');
  if (title.length > GMC_LIMITS.title) {
    issue('warning', 'title_truncated');
    title = truncate(title, GMC_LIMITS.title);
  }

  let description = clean(stripTags(source.product.description ?? ''));
  if (description.length === 0) {
    issue('warning', 'description_missing');
    description = clean(source.product.title);
  }
  if (description.length > GMC_LIMITS.description) {
    issue('warning', 'description_truncated');
    description = truncate(description, GMC_LIMITS.description);
  }

  const brandText = source.product.brand ? clean(source.product.brand) : '';
  const brand = brandText ? truncate(brandText, GMC_LIMITS.brand) : null;
  if (!brand) issue('warning', 'no_brand');
  let gtin = source.variant.gtin?.replace(/[\s-]/g, '') || null;
  if (gtin && !isValidGtin(gtin)) {
    // A wrong GTIN gets an item disapproved; better to send none.
    issue('warning', 'invalid_gtin');
    gtin = null;
  }
  const mpnText = source.variant.mpn ? clean(source.variant.mpn) : '';
  const mpn = mpnText ? truncate(mpnText, GMC_LIMITS.mpn) : null;
  // Google's rule: a product has identifiers when it has a GTIN, or a brand
  // and an MPN. Otherwise say so, rather than be flagged for missing ones.
  const identifierExists = gtin !== null || (brand !== null && mpn !== null);
  if (!identifierExists) issue('warning', 'no_identifiers');

  if (issues.some((i) => i.severity === 'error')) return { kind: 'excluded', issues };

  const productTypeText = source.product.productType ? clean(source.product.productType) : '';

  const item: GmcItem = {
    id: sku,
    itemGroupId: source.product.variantCount > 1 ? source.product.id : null,
    title,
    description,
    link,
    imageLink: images[0]!,
    additionalImageLinks: images.slice(1, 1 + GMC_LIMITS.additionalImages),
    availability,
    priceMinor: price.amountMinor,
    currency: price.currency,
    multipack: pack > 1 ? pack : null,
    brand,
    gtin,
    mpn,
    identifierExists,
    condition: 'new',
    productType: productTypeText ? truncate(productTypeText, GMC_LIMITS.productType) : null,
  };
  return { kind: 'item', item, issues };
}

// ---------------------------------------------------------------------------
// XML
// ---------------------------------------------------------------------------

export interface GmcChannel {
  title: string;
  /** Storefront origin. */
  link: string;
  description: string;
}

/**
 * RSS 2.0 with Google's namespace, written by hand: the format is a dozen
 * elements, and escaping five characters plus dropping the code points XML
 * 1.0 forbids is all a serializer would do for us (no new dependency).
 * Items are sorted by id so identical catalogs give identical bytes.
 */
export function renderGmcXml(channel: GmcChannel, items: readonly GmcItem[]): string {
  const lines: string[] = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<rss version="2.0" xmlns:g="${GMC_NAMESPACE}">`,
    '<channel>',
    `<title>${xmlText(channel.title)}</title>`,
    `<link>${xmlText(channel.link)}</link>`,
    `<description>${xmlText(channel.description)}</description>`,
  ];
  for (const item of [...items].sort((a, b) => compare(a.id, b.id))) {
    const el = (name: string, value: string | null) =>
      value === null ? null : `<g:${name}>${xmlText(value)}</g:${name}>`;
    const parts = [
      el('id', item.id),
      el('item_group_id', item.itemGroupId),
      el('title', item.title),
      el('description', item.description),
      el('link', item.link),
      el('image_link', item.imageLink),
      ...item.additionalImageLinks.map((url) => el('additional_image_link', url)),
      el('availability', item.availability),
      el('price', `${toDecimalString(money(item.priceMinor, item.currency))} ${item.currency}`),
      el('multipack', item.multipack === null ? null : String(item.multipack)),
      el('brand', item.brand),
      el('gtin', item.gtin),
      el('mpn', item.mpn),
      el('identifier_exists', item.identifierExists ? null : 'no'),
      el('condition', item.condition),
      el('product_type', item.productType),
    ].filter((part): part is string => part !== null);
    lines.push(`<item>${parts.join('')}</item>`);
  }
  lines.push('</channel>', '</rss>', '');
  return lines.join('\n');
}

/** Escapes text for an XML element and drops characters XML 1.0 can't carry. */
export function xmlText(value: string): string {
  return value
    .replace(/[^\t\n\r -퟿-�\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// ---------------------------------------------------------------------------
// Diff and anomalies
// ---------------------------------------------------------------------------

export interface GmcItemChange {
  id: string;
  fields: Array<keyof GmcItem>;
}

export interface GmcDiff {
  added: string[];
  removed: string[];
  changed: GmcItemChange[];
  unchangedCount: number;
  /** in_stock → out_of_stock, among items in both feeds. */
  wentOutOfStock: string[];
  /** Items whose price moved by at least PRICE_SWING_BPS. */
  priceSwings: Array<{ id: string; fromMinor: number; toMinor: number }>;
}

export function isEmptyDiff(diff: GmcDiff): boolean {
  return diff.added.length === 0 && diff.removed.length === 0 && diff.changed.length === 0;
}

/** A price move of 50% or more counts as a swing. */
export const PRICE_SWING_BPS = 5000;

export function diffGmcItems(previous: readonly GmcItem[], next: readonly GmcItem[]): GmcDiff {
  const before = new Map(previous.map((item) => [item.id, item]));
  const after = new Map(next.map((item) => [item.id, item]));
  const diff: GmcDiff = {
    added: [],
    removed: [],
    changed: [],
    unchangedCount: 0,
    wentOutOfStock: [],
    priceSwings: [],
  };
  for (const [id, item] of after) {
    const old = before.get(id);
    if (!old) {
      diff.added.push(id);
      continue;
    }
    const fields = (Object.keys(item) as Array<keyof GmcItem>).filter(
      (key) => JSON.stringify(item[key]) !== JSON.stringify(old[key]),
    );
    if (fields.length === 0) {
      diff.unchangedCount += 1;
      continue;
    }
    diff.changed.push({ id, fields });
    if (old.availability === 'in_stock' && item.availability === 'out_of_stock') {
      diff.wentOutOfStock.push(id);
    }
    if (
      old.currency === item.currency &&
      changeBasisPoints(old.priceMinor, item.priceMinor) >= PRICE_SWING_BPS
    ) {
      diff.priceSwings.push({ id, fromMinor: old.priceMinor, toMinor: item.priceMinor });
    }
  }
  for (const id of before.keys()) if (!after.has(id)) diff.removed.push(id);
  diff.added.sort(compare);
  diff.removed.sort(compare);
  diff.changed.sort((a, b) => compare(a.id, b.id));
  diff.wentOutOfStock.sort(compare);
  diff.priceSwings.sort((a, b) => compare(a.id, b.id));
  return diff;
}

export const FEED_ANOMALY_KINDS = [
  'mass_removal',
  'emptied',
  'mass_out_of_stock',
  'price_swings',
  'items_excluded',
] as const;
export type FeedAnomalyKind = (typeof FEED_ANOMALY_KINDS)[number];

export interface FeedAnomaly {
  kind: FeedAnomalyKind;
  /** halt: not published, the previous feed keeps being served. warn: published + alert. */
  severity: 'halt' | 'warn';
  message: string;
}

/**
 * Limits are constants, not settings (as with the supplier-sync halt).
 *
 * Only *removal* halts. Price and availability changes always publish,
 * however large: they are what the product pages already say (same
 * snapshot), and holding them back would make the served feed disagree with
 * the landing pages — the mismatch Merchant Center suspends for. A mass
 * removal is different: it is the signature of a bug or a bad restore
 * (empty snapshot table, visibility broken), and delisting is the one change
 * that is slow to undo in Merchant Center (items go back through review and
 * lose their history).
 */
export const FEED_ANOMALY_LIMITS = {
  /** Halt when more than this share of the published items would disappear… */
  removalShare: 0.25,
  /** …and at least this many. */
  removalMinimum: 3,
  /** Warn when more than this share of shared items flip in → out of stock… */
  outOfStockShare: 0.3,
  outOfStockMinimum: 5,
  /** Warn when more than this share of shared items swing ≥ 50% in price… */
  priceSwingShare: 0.1,
  priceSwingMinimum: 3,
} as const;

export function detectFeedAnomalies(input: {
  previousCount: number;
  diff: GmcDiff;
  nextCount: number;
  excludedCount: number;
}): FeedAnomaly[] {
  const { previousCount, diff, nextCount, excludedCount } = input;
  const limits = FEED_ANOMALY_LIMITS;
  const anomalies: FeedAnomaly[] = [];
  const pct = (n: number, of: number) => `${Math.round((n / of) * 100)}%`;

  if (previousCount > 0 && nextCount === 0) {
    anomalies.push({
      kind: 'emptied',
      severity: 'halt',
      message: `The new feed has no items; the published one has ${previousCount}.`,
    });
  } else if (
    previousCount > 0 &&
    diff.removed.length >= limits.removalMinimum &&
    diff.removed.length / previousCount > limits.removalShare
  ) {
    anomalies.push({
      kind: 'mass_removal',
      severity: 'halt',
      message: `${diff.removed.length} of ${previousCount} published items (${pct(diff.removed.length, previousCount)}) would be removed.`,
    });
  }

  const shared = diff.changed.length + diff.unchangedCount;
  if (
    shared > 0 &&
    diff.wentOutOfStock.length >= limits.outOfStockMinimum &&
    diff.wentOutOfStock.length / shared > limits.outOfStockShare
  ) {
    anomalies.push({
      kind: 'mass_out_of_stock',
      severity: 'warn',
      message: `${diff.wentOutOfStock.length} items (${pct(diff.wentOutOfStock.length, shared)}) went out of stock.`,
    });
  }
  if (
    shared > 0 &&
    diff.priceSwings.length >= limits.priceSwingMinimum &&
    diff.priceSwings.length / shared > limits.priceSwingShare
  ) {
    anomalies.push({
      kind: 'price_swings',
      severity: 'warn',
      message: `${diff.priceSwings.length} items changed price by 50% or more. The storefront shows the same prices: check the catalog, not the feed.`,
    });
  }
  if (excludedCount > 0) {
    anomalies.push({
      kind: 'items_excluded',
      severity: 'warn',
      message: `${excludedCount} offered variants were left out of the feed because of errors (see the run's issues).`,
    });
  }
  return anomalies;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function isWebUrl(value: string, requireHttps = false): boolean {
  try {
    const url = new URL(value);
    if (requireHttps) return url.protocol === 'https:';
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

/** GS1 check digit for GTIN-8/12/13/14. */
export function isValidGtin(value: string): boolean {
  if (!/^(\d{8}|\d{12}|\d{13}|\d{14})$/.test(value)) return false;
  const digits = [...value].map(Number);
  const check = digits.pop()!;
  const sum = digits
    .reverse()
    .reduce((acc, digit, index) => acc + digit * (index % 2 === 0 ? 3 : 1), 0);
  return (10 - (sum % 10)) % 10 === check;
}

function stripTags(value: string): string {
  return value
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/gi, '&');
}

function clean(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

/** Cuts at a word boundary where one is near; never splits a surrogate pair. */
function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  let cut = value.slice(0, max - 1);
  if (/[\uD800-\uDBFF]$/.test(cut)) cut = cut.slice(0, -1);
  const space = cut.lastIndexOf(' ');
  return `${space > max * 0.6 ? cut.slice(0, space) : cut}…`;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
