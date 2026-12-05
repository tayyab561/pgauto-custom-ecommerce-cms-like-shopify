import {
  type SupplierProfileConfig,
  type SupplierRow,
  type SyncAnomaly,
  type SyncStats,
  SYNC_ANOMALY_LIMITS,
  applySkuFallback,
  changeBasisPoints,
  detectSyncAnomalies,
  normalizeMpn,
  skuMatchesPattern,
  supplierRowSchema,
} from '@pgautohub/shared';

/**
 * Supplier file → dry-run diff. Pure: no database, no clock.
 *
 * The service loads the context (this supplier's links and levels, candidate
 * variants) and calls this twice — at analyze time to build the preview, and
 * again inside the apply transaction against freshly locked rows. Everything
 * it returns is scoped to ONE supplier: it is only ever handed that
 * supplier's supplier_products and the levels at that supplier's locations,
 * and it refuses variants another supplier already carries.
 */

export interface ParsedRow {
  row: number;
  data: SupplierRow;
}

export interface RowResult {
  row: number;
  supplierSku: string;
  action: 'changed' | 'unchanged' | 'unmatched' | 'excluded' | 'error';
  matchedBy?: 'link' | 'mpn' | 'sku_fallback';
  sku?: string;
  message?: string;
  /** Rows folded into this one because they repeat its supplier SKU. */
  mergedRows?: number[];
}

export interface LevelChangePlan {
  variantId: string;
  sku: string;
  inventoryItemId: string | null;
  locationId: string;
  locationCode: string;
  from: number;
  to: number;
}

export interface CostChangePlan {
  supplierSku: string;
  from: number;
  to: number;
  swing: boolean;
}

export interface SupplierProductPlan {
  supplierSku: string;
  supplierMpn: string | null;
  supplierTitle: string | null;
  costMinor: number | undefined;
  variantId: string | null;
}

export interface SyncDiff {
  rows: RowResult[];
  levelChanges: LevelChangePlan[];
  costChanges: CostChangePlan[];
  supplierProducts: SupplierProductPlan[];
  /** Supplier SKUs linked before this run but absent from the file (left unchanged). */
  missing: string[];
  stats: SyncStats;
  anomalies: SyncAnomaly[];
  counts: {
    totalRows: number;
    matchedCount: number;
    unmatchedCount: number;
    changedCount: number;
    excludedCount: number;
    errorCount: number;
    missingCount: number;
  };
}

export interface MatchContext {
  config: SupplierProfileConfig;
  /** Our location code → id, for locations THIS supplier owns. Nothing else. */
  ownedLocations: Map<string, { id: string; code: string }>;
  /** This supplier's supplier_products, by supplier SKU. */
  links: Map<string, { variantId: string | null; costMinor: number | null }>;
  /** Candidate variants by id, normalized MPN, and SKU. */
  variantsById: Map<string, CandidateVariant>;
  variantsByMpn: Map<string, CandidateVariant[]>;
  variantsBySku: Map<string, CandidateVariant>;
  /** Variant ids some OTHER supplier carries: refused by this supplier's matcher. */
  otherSuppliersVariants: Set<string>;
  /** Levels at this supplier's locations: key `${variantId}:${locationId}`. */
  levels: Map<string, { onHand: number }>;
}

export interface CandidateVariant {
  id: string;
  sku: string;
  mpn: string | null;
  inventoryItemId: string | null;
}

/** Validates raw CSV records with the profile's row schema. Bad rows become error results. */
export function parseSupplierRows(
  raw: Array<Record<string, string>>,
  config: SupplierProfileConfig,
): { parsed: ParsedRow[]; errors: RowResult[] } {
  const schema = supplierRowSchema(config);
  const parsed: ParsedRow[] = [];
  const errors: RowResult[] = [];
  raw.forEach((record, index) => {
    // +2: the header is line 1 and spreadsheet rows are 1-based.
    const row = index + 2;
    const result = schema.safeParse(record);
    if (result.success) {
      parsed.push({ row, data: result.data });
    } else {
      errors.push({
        row,
        supplierSku: String(record.part_number ?? record.item ?? '').slice(0, 64),
        action: 'error',
        message: result.error.issues[0]?.message ?? 'Invalid row',
      });
    }
  });
  return { parsed, errors };
}

/** MPNs and fallback SKUs to look up for these rows. */
export function lookupKeys(parsed: ParsedRow[], config: SupplierProfileConfig) {
  const mpns = new Set<string>();
  const skus = new Set<string>();
  for (const { data } of parsed) {
    if (data.supplierMpn) mpns.add(normalizeMpn(data.supplierMpn));
    skus.add(applySkuFallback(data.supplierSku, config.skuFallback));
  }
  return { mpns: [...mpns], skus: [...skus] };
}

interface Group {
  first: ParsedRow;
  mergedRows: number[];
  /** Our location code → summed quantity. */
  quantities: Map<string, number>;
}

export function diffSupplierRows(
  parsed: ParsedRow[],
  parseErrors: RowResult[],
  ctx: MatchContext,
  totalRows: number,
): SyncDiff {
  const { config } = ctx;
  const excluded = (sku: string) => config.excludeSkus.some((p) => skuMatchesPattern(sku, p));

  // 1. Fold repeated supplier SKUs (a part listed twice, or once per warehouse).
  const groups = new Map<string, Group>();
  for (const parsedRow of parsed) {
    const key = parsedRow.data.supplierSku;
    let group = groups.get(key);
    if (!group) {
      group = { first: parsedRow, mergedRows: [], quantities: new Map() };
      groups.set(key, group);
    } else {
      group.mergedRows.push(parsedRow.row);
    }
    for (const { locationCode, quantity } of parsedRow.data.quantities) {
      group.quantities.set(locationCode, (group.quantities.get(locationCode) ?? 0) + quantity);
    }
  }

  const rows: RowResult[] = [...parseErrors];
  const supplierProducts: SupplierProductPlan[] = [];
  const costChanges: CostChangePlan[] = [];
  // `${variantId}:${locationId}` → target; summed across supplier SKUs that
  // resolve to the same variant (duplicate MPNs per location).
  const targets = new Map<
    string,
    { variant: CandidateVariant; locationId: string; locationCode: string; to: number }
  >();
  const resultForVariant = new Map<string, RowResult[]>();
  const costChangedSkus = new Set<string>();

  for (const [supplierSku, group] of groups) {
    const { data, row } = group.first;
    const result: RowResult = { row, supplierSku, action: 'unchanged' };
    if (group.mergedRows.length > 0) result.mergedRows = group.mergedRows;
    rows.push(result);

    if (excluded(supplierSku)) {
      result.action = 'excluded';
      result.message = 'Supplier SKU matches an exclusion rule';
      continue;
    }

    // 2. Match: existing link → MPN → fallback SKU transform.
    let variant: CandidateVariant | undefined;
    const link = ctx.links.get(supplierSku);
    if (link?.variantId) {
      variant = ctx.variantsById.get(link.variantId);
      if (
        variant &&
        data.supplierMpn &&
        variant.mpn &&
        normalizeMpn(variant.mpn) !== normalizeMpn(data.supplierMpn)
      ) {
        result.action = 'error';
        result.message = `MPN ${data.supplierMpn} disagrees with linked ${variant.sku} (MPN ${variant.mpn})`;
        continue;
      }
      if (variant) result.matchedBy = 'link';
    }
    if (!variant && data.supplierMpn) {
      const candidates = ctx.variantsByMpn.get(normalizeMpn(data.supplierMpn)) ?? [];
      if (candidates.length > 1) {
        result.action = 'error';
        result.message = `MPN ${data.supplierMpn} matches ${candidates.length} variants: ${candidates.map((c) => c.sku).join(', ')}`;
        continue;
      }
      if (candidates.length === 1) {
        variant = candidates[0];
        result.matchedBy = 'mpn';
      }
    }
    if (!variant) {
      variant = ctx.variantsBySku.get(applySkuFallback(supplierSku, config.skuFallback));
      if (variant) result.matchedBy = 'sku_fallback';
    }

    if (variant && excluded(variant.sku)) {
      result.action = 'excluded';
      result.sku = variant.sku;
      result.message = `Our SKU ${variant.sku} matches an exclusion rule`;
      continue;
    }
    // Guarantee 2: one supplier's file never touches another supplier's SKUs.
    if (variant && ctx.otherSuppliersVariants.has(variant.id)) {
      result.action = 'excluded';
      result.sku = variant.sku;
      result.message = `${variant.sku} is carried by another supplier`;
      delete result.matchedBy;
      continue;
    }

    // The profile was validated against owned locations when saved, so a miss
    // here means the profile or a location changed underneath it. Refuse the
    // row before anything about it is planned.
    const foreign = [...group.quantities.keys()].find((code) => !ctx.ownedLocations.has(code));
    if (foreign) {
      result.action = 'error';
      result.message = `Location ${foreign} is not owned by this supplier`;
      continue;
    }

    // 3. Supplier product row (written whether or not it matched, so the
    //    report can list unmatched rows on later runs too).
    supplierProducts.push({
      supplierSku,
      supplierMpn: data.supplierMpn ?? null,
      supplierTitle: data.title ?? null,
      costMinor: data.costMinor,
      variantId: variant?.id ?? null,
    });
    if (
      link &&
      link.costMinor !== null &&
      data.costMinor !== undefined &&
      link.costMinor !== data.costMinor
    ) {
      costChanges.push({
        supplierSku,
        from: link.costMinor,
        to: data.costMinor,
        swing:
          changeBasisPoints(link.costMinor, data.costMinor) >=
          SYNC_ANOMALY_LIMITS.costSwingBasisPoints,
      });
      costChangedSkus.add(supplierSku);
      result.action = 'changed';
    }

    if (!variant) {
      result.action = 'unmatched';
      result.message = 'No variant with this MPN or SKU';
      continue;
    }
    result.sku = variant.sku;
    const forVariant = resultForVariant.get(variant.id) ?? [];
    forVariant.push(result);
    resultForVariant.set(variant.id, forVariant);

    // 4. Stock targets, only at locations this supplier owns (checked above).
    for (const [locationCode, quantity] of group.quantities) {
      const location = ctx.ownedLocations.get(locationCode)!;
      const key = `${variant.id}:${location.id}`;
      const existing = targets.get(key);
      targets.set(key, {
        variant,
        locationId: location.id,
        locationCode,
        to: (existing?.to ?? 0) + quantity,
      });
    }
  }

  // 5. Level changes against current stock.
  const levelChanges: LevelChangePlan[] = [];
  for (const [key, target] of targets) {
    const from = ctx.levels.get(key)?.onHand ?? 0;
    if (from === target.to) continue;
    levelChanges.push({
      variantId: target.variant.id,
      sku: target.variant.sku,
      inventoryItemId: target.variant.inventoryItemId,
      locationId: target.locationId,
      locationCode: target.locationCode,
      from,
      to: target.to,
    });
    for (const result of resultForVariant.get(target.variant.id) ?? []) {
      if (result.action === 'unchanged') result.action = 'changed';
    }
  }

  // 6. Missing: linked before, absent now. Left as they are, but counted.
  // A row that failed validation still names its SKU: it is an error, not missing.
  const seen = new Set([...groups.keys(), ...parseErrors.map((e) => e.supplierSku)]);
  const missing = [...ctx.links.entries()]
    .filter(([sku, link]) => link.variantId !== null && !seen.has(sku) && !excluded(sku))
    .map(([sku]) => sku);

  // 7. Anomaly statistics, over this supplier's in-stock levels for its
  //    linked or now-matched variants.
  const relevantVariants = new Set<string>([
    ...[...ctx.links.values()].flatMap((l) => (l.variantId ? [l.variantId] : [])),
    ...[...targets.values()].map((t) => t.variant.id),
  ]);
  let inStockLevels = 0;
  for (const [key, level] of ctx.levels) {
    if (level.onHand > 0 && relevantVariants.has(key.split(':')[0]!)) inStockLevels += 1;
  }
  const zeroedLevels = levelChanges.filter((c) => c.from > 0 && c.to === 0).length;
  const errorCount = rows.filter((r) => r.action === 'error').length;
  const knownLinked = [...ctx.links.values()].filter((l) => l.variantId !== null).length;

  const stats: SyncStats = {
    totalRows,
    errorRows: errorCount,
    inStockLevels,
    zeroedLevels,
    knownLinked,
    missingLinked: missing.length,
    costChanges: costChanges.length,
    costSwings: costChanges.filter((c) => c.swing).length,
  };

  return {
    rows: rows.sort((a, b) => a.row - b.row),
    levelChanges,
    costChanges,
    supplierProducts,
    missing,
    stats,
    anomalies: detectSyncAnomalies(stats),
    counts: {
      totalRows,
      matchedCount: rows.filter((r) => r.matchedBy !== undefined && r.action !== 'error').length,
      unmatchedCount: rows.filter((r) => r.action === 'unmatched').length,
      changedCount: levelChanges.length + costChangedSkus.size,
      excludedCount: rows.filter((r) => r.action === 'excluded').length,
      errorCount,
      missingCount: missing.length,
    },
  };
}
