import { z } from 'zod';
import { parseDecimalToMinor } from '../money';

/**
 * Supplier mapping profiles and the row schema each one reads with.
 *
 * A profile says how ONE supplier's file is shaped: which format (and so which
 * zod row schema), which of the file's warehouses is which of our locations,
 * how to turn their SKU into ours when the MPN match misses, and which SKUs
 * to leave alone. Rows are validated the way `importRowSchema` validates CSV
 * import rows: a bad cell is an error row in the dry-run report, never a
 * failed run and never a guess.
 */

export const SUPPLIER_FILE_FORMATS = ['rimsource-wide-v1', 'autocare-long-v1'] as const;
export type SupplierFileFormat = (typeof SUPPLIER_FILE_FORMATS)[number];

/** Largest quantity a supplier row may state. Above this is a typo, not stock. */
export const MAX_SUPPLIER_QUANTITY = 100_000;

const fileLocationKey = z
  .string()
  .trim()
  .min(1)
  .max(32)
  .regex(/^[A-Za-z0-9_-]+$/, 'File location keys may contain letters, digits, _ and -');

const locationCode = z.string().trim().min(1).max(64);

/** `*` is the only wildcard; everything else is literal. */
const skuPattern = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9*._/-]+$/, 'SKU patterns may contain letters, digits, . _ / - and *');

export const supplierProfileConfigSchema = z
  .object({
    format: z.enum(SUPPLIER_FILE_FORMATS),
    /**
     * File warehouse key → our location code. For the wide format the key
     * names a `qty_<key>` column; for the long format it is a value of the
     * `warehouse` column. Every target must be a location this supplier owns.
     */
    locations: z
      .record(fileLocationKey, locationCode)
      .refine((map) => Object.keys(map).length >= 1, 'Map at least one location')
      .refine((map) => Object.keys(map).length <= 10, 'At most 10 locations')
      .refine(
        (map) =>
          new Set(Object.keys(map).map((k) => k.toUpperCase())).size === Object.keys(map).length,
        'File location keys must be unique ignoring case',
      ),
    /** Applied to the supplier SKU only when the MPN match misses. */
    skuFallback: z
      .object({
        stripPrefix: z.string().trim().min(1).max(20).optional(),
        stripSuffix: z.string().trim().min(1).max(20).optional(),
        uppercase: z.boolean().optional(),
      })
      .strict()
      .default({}),
    /** Matched against the supplier SKU and our SKU; a hit leaves the row untouched. */
    excludeSkus: z.array(skuPattern).max(200).default([]),
  })
  .strict();
export type SupplierProfileConfig = z.infer<typeof supplierProfileConfigSchema>;

/** One supplier row after validation, whatever the file's shape. */
export interface SupplierRow {
  supplierSku: string;
  supplierMpn?: string;
  title?: string;
  costMinor?: number;
  /** Our location code → quantity. */
  quantities: Array<{ locationCode: string; quantity: number }>;
}

// ---------------------------------------------------------------------------
// Cell parsers
// ---------------------------------------------------------------------------

function requiredText(column: string, max: number) {
  return z
    .string({ error: `Missing ${column}` })
    .trim()
    .min(1, `Missing ${column}`)
    .max(max, `${column} must be at most ${max} characters`);
}

function optionalText(max: number) {
  return z
    .string()
    .optional()
    .transform((raw) => (raw === undefined || raw.trim() === '' ? undefined : raw.trim()))
    .pipe(z.string().max(max).optional());
}

/** A stock quantity: a whole number from 0 to MAX_SUPPLIER_QUANTITY. Blank is an error. */
function quantityCell(column: string) {
  return z.string({ error: `Missing ${column}` }).transform((raw, ctx) => {
    const value = raw.trim();
    if (!/^\d+$/.test(value)) {
      ctx.addIssue({
        code: 'custom',
        message:
          value === ''
            ? `Missing ${column}`
            : `${column} "${value.slice(0, 20)}" must be a whole number of units, 0 or more`,
      });
      return z.NEVER;
    }
    const quantity = Number(value);
    if (quantity > MAX_SUPPLIER_QUANTITY) {
      ctx.addIssue({
        code: 'custom',
        message: `${column} must be at most ${MAX_SUPPLIER_QUANTITY}`,
      });
      return z.NEVER;
    }
    return quantity;
  });
}

/** Dollars-and-cents cost ("123.45"). Blank → undefined ("leave as is"). */
function optionalDecimalCost(column: string) {
  return z
    .string()
    .optional()
    .transform((raw, ctx) => {
      if (raw === undefined || raw.trim() === '') return undefined;
      const minor = parseDecimalToMinor(raw);
      if (minor === null || minor > 100_000_000) {
        ctx.addIssue({
          code: 'custom',
          message: `${column} "${raw.trim().slice(0, 20)}" must be an amount like 123.45`,
        });
        return z.NEVER;
      }
      return minor;
    });
}

/** Whole-cents cost ("12345"). A decimal here means dollars were exported: an error. */
function optionalMinorCost(column: string) {
  return z
    .string()
    .optional()
    .transform((raw, ctx) => {
      if (raw === undefined || raw.trim() === '') return undefined;
      const value = raw.trim();
      if (!/^\d+$/.test(value) || Number(value) > 100_000_000) {
        ctx.addIssue({
          code: 'custom',
          message: `${column} "${value.slice(0, 20)}" must be whole cents, not a decimal`,
        });
        return z.NEVER;
      }
      return Number(value);
    });
}

// ---------------------------------------------------------------------------
// Row schemas, one per format
// ---------------------------------------------------------------------------

type RawRow = Record<string, string>;

/**
 * RimSource-style: one row per part, one `qty_<key>` column per warehouse.
 *   part_number, mfr_part_no, description, cost, qty_fl, qty_tx …
 */
function rimsourceWideRowSchema(config: SupplierProfileConfig): z.ZodType<SupplierRow, RawRow> {
  const quantityColumns = Object.entries(config.locations).map(([key, code]) => ({
    column: `qty_${key.toLowerCase()}`,
    code,
  }));
  const base = z.object({
    part_number: requiredText('part_number', 64),
    mfr_part_no: optionalText(64),
    description: optionalText(200),
    cost: optionalDecimalCost('cost'),
    ...Object.fromEntries(quantityColumns.map(({ column }) => [column, quantityCell(column)])),
  });
  return base.transform((row) => {
    const values = row as unknown as Record<string, unknown>;
    return {
      supplierSku: row.part_number,
      supplierMpn: row.mfr_part_no,
      title: row.description,
      costMinor: row.cost,
      quantities: quantityColumns.map(({ column, code }) => ({
        locationCode: code,
        quantity: values[column] as number,
      })),
    };
  }) as unknown as z.ZodType<SupplierRow, RawRow>;
}

/**
 * AutoCare-style: one row per part per warehouse.
 *   item, mpn, name, unit_cost_cents, warehouse, qty
 * A part stocked in two warehouses appears twice; the matcher sums duplicates.
 */
function autocareLongRowSchema(config: SupplierProfileConfig): z.ZodType<SupplierRow, RawRow> {
  const byWarehouse = new Map(
    Object.entries(config.locations).map(([key, code]) => [key.toUpperCase(), code]),
  );
  return z
    .object({
      item: requiredText('item', 64),
      mpn: optionalText(64),
      name: optionalText(200),
      unit_cost_cents: optionalMinorCost('unit_cost_cents'),
      warehouse: requiredText('warehouse', 32),
      qty: quantityCell('qty'),
    })
    .transform((row, ctx) => {
      const code = byWarehouse.get(row.warehouse.toUpperCase());
      if (!code) {
        ctx.addIssue({
          code: 'custom',
          message: `warehouse "${row.warehouse.slice(0, 32)}" is not mapped in this supplier's profile`,
        });
        return z.NEVER;
      }
      return {
        supplierSku: row.item,
        supplierMpn: row.mpn,
        title: row.name,
        costMinor: row.unit_cost_cents,
        quantities: [{ locationCode: code, quantity: row.qty }],
      };
    }) as unknown as z.ZodType<SupplierRow, RawRow>;
}

/** The zod schema that reads one row of this profile's files. */
export function supplierRowSchema(config: SupplierProfileConfig): z.ZodType<SupplierRow, RawRow> {
  switch (config.format) {
    case 'rimsource-wide-v1':
      return rimsourceWideRowSchema(config);
    case 'autocare-long-v1':
      return autocareLongRowSchema(config);
  }
}

/** Header columns a file must have, after lower-casing. Missing ones fail the whole file. */
export function requiredSupplierColumns(config: SupplierProfileConfig): string[] {
  switch (config.format) {
    case 'rimsource-wide-v1':
      return ['part_number', ...Object.keys(config.locations).map((k) => `qty_${k.toLowerCase()}`)];
    case 'autocare-long-v1':
      return ['item', 'warehouse', 'qty'];
  }
}

// ---------------------------------------------------------------------------
// Matching helpers
// ---------------------------------------------------------------------------

/** The configured fallback transform: supplier SKU → candidate for our SKU. */
export function applySkuFallback(
  supplierSku: string,
  fallback: SupplierProfileConfig['skuFallback'],
): string {
  let sku = supplierSku.trim();
  const { stripPrefix, stripSuffix, uppercase } = fallback;
  if (stripPrefix && sku.toUpperCase().startsWith(stripPrefix.toUpperCase())) {
    sku = sku.slice(stripPrefix.length);
  }
  if (stripSuffix && sku.toUpperCase().endsWith(stripSuffix.toUpperCase())) {
    sku = sku.slice(0, sku.length - stripSuffix.length);
  }
  return uppercase ? sku.toUpperCase() : sku;
}

/** Case-insensitive glob where `*` matches any run of characters. */
export function skuMatchesPattern(sku: string, pattern: string): boolean {
  const escaped = pattern
    .split('*')
    .map((part) => part.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&'))
    .join('.*');
  return new RegExp(`^${escaped}$`, 'i').test(sku);
}

/** MPNs are compared trimmed and upper-cased; suppliers disagree on case. */
export function normalizeMpn(mpn: string): string {
  return mpn.trim().toUpperCase();
}

// ---------------------------------------------------------------------------
// Anomaly halt
// ---------------------------------------------------------------------------

/**
 * Thresholds for the anomaly halt. Constants, not settings: the halt is
 * mandatory (architecture.md, guarantee 1) and there is deliberately no way
 * to switch it off or loosen it from the admin.
 */
export const SYNC_ANOMALY_LIMITS = {
  /** Halt when more than this percent of in-stock levels would drop to zero… */
  zeroOutPercent: 30,
  /** …and at least this many would (one SKU selling out is not an anomaly). */
  zeroOutMinCount: 2,
  /** Halt when more than this percent of rows are errors… */
  errorPercent: 20,
  errorMinCount: 3,
  /** Halt when more than this percent of already-linked products are absent… */
  missingPercent: 30,
  /** …but only once the supplier has this many linked products. */
  missingMinKnown: 10,
  /** A cost change at least this big (basis points; 5000 = 50%) is a swing. */
  costSwingBasisPoints: 5000,
  /** Halt when more than this percent of cost changes are swings… */
  costSwingPercent: 10,
  costSwingMinCount: 3,
} as const;

export type SyncAnomalyCode = 'mass_zero_out' | 'error_rate' | 'missing_products' | 'cost_swings';

export interface SyncAnomaly {
  code: SyncAnomalyCode;
  message: string;
}

export interface SyncStats {
  totalRows: number;
  errorRows: number;
  /** Levels at this supplier's locations, for its linked variants, with on_hand > 0. */
  inStockLevels: number;
  /** Of those, how many this file would set to 0. */
  zeroedLevels: number;
  /** Supplier products already linked to a variant before this run. */
  knownLinked: number;
  /** Of those, how many are absent from the file. */
  missingLinked: number;
  /** Rows whose cost changed. */
  costChanges: number;
  /** Of those, how many moved by at least costSwingBasisPoints. */
  costSwings: number;
}

/** Pure: which anomaly checks this run trips. Any result means HALT. */
export function detectSyncAnomalies(stats: SyncStats): SyncAnomaly[] {
  const L = SYNC_ANOMALY_LIMITS;
  const anomalies: SyncAnomaly[] = [];
  // Integer cross-multiplication: no float ratio decides a halt.
  if (
    stats.zeroedLevels >= L.zeroOutMinCount &&
    stats.zeroedLevels * 100 > stats.inStockLevels * L.zeroOutPercent
  ) {
    anomalies.push({
      code: 'mass_zero_out',
      message: `${stats.zeroedLevels} of ${stats.inStockLevels} in-stock levels would drop to zero (limit ${L.zeroOutPercent}%)`,
    });
  }
  if (
    stats.errorRows >= L.errorMinCount &&
    stats.errorRows * 100 > stats.totalRows * L.errorPercent
  ) {
    anomalies.push({
      code: 'error_rate',
      message: `${stats.errorRows} of ${stats.totalRows} rows are invalid (limit ${L.errorPercent}%)`,
    });
  }
  if (
    stats.knownLinked >= L.missingMinKnown &&
    stats.missingLinked * 100 > stats.knownLinked * L.missingPercent
  ) {
    anomalies.push({
      code: 'missing_products',
      message: `${stats.missingLinked} of ${stats.knownLinked} known products are missing from the file (limit ${L.missingPercent}%) — truncated file?`,
    });
  }
  if (
    stats.costSwings >= L.costSwingMinCount &&
    stats.costSwings * 100 > stats.costChanges * L.costSwingPercent
  ) {
    anomalies.push({
      code: 'cost_swings',
      message: `${stats.costSwings} of ${stats.costChanges} cost changes moved by ${L.costSwingBasisPoints / 100}% or more`,
    });
  }
  return anomalies;
}
