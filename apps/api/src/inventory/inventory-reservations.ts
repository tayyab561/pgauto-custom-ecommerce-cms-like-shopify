import { Prisma } from '@pgautohub/db';

/**
 * The only code that writes `inventory_levels.reserved` (M5).
 *
 * A reservation holds units at one level for one checkout and, once the
 * order is placed, for that order until payment (M6) or expiry. Payment
 * COMMITS it (commitForOrder): `reserved` falls here and `on_hand` falls by
 * the same units through a SALE row in inventory-ledger.ts, in the caller's
 * one transaction, under the level locks taken here. The level's
 * `reserved` is always Σ quantity of its ACTIVE reservations: every function
 * here changes both in the same transaction, under row locks.
 *
 * This file never touches `on_hand` — that stays with `inventory-ledger.ts`.
 * `inventory.test.ts` fails if any other source file writes a level, or if
 * this one writes `on_hand`.
 *
 * Locking, so concurrent checkouts can't oversell or deadlock:
 *   1. the caller locks its checkout row (one writer per checkout);
 *   2. reservation rows are locked next;
 *   3. every level the operation touches is locked in ONE statement, in id
 *      order. Two transactions therefore always take level locks in the same
 *      order, and the second waits for the first to commit, then sees what
 *      the first reserved.
 * Availability is computed from the locked rows (on_hand − reserved), not
 * from the materialized snapshot: the snapshot lags by design, the lock
 * doesn't.
 */

type Tx = Prisma.TransactionClient;

export type ReleaseReason =
  'cart_changed' | 'expired' | 'rereserved' | 'order_cancelled' | 'payment_canceled';

export interface ReservationRequest {
  variantId: string;
  quantity: number;
}

export interface Shortage {
  variantId: string;
  requested: number;
  available: number;
}

export class InsufficientStockError extends Error {
  constructor(readonly shortages: Shortage[]) {
    super(`Not enough stock for ${shortages.map((s) => s.variantId).join(', ')}`);
    this.name = 'InsufficientStockError';
  }
}

interface LockedLevelRow {
  id: string;
  inventory_item_id: string;
  variant_id: string;
  sku: string;
  location_id: string;
  location_code: string;
  location_active: boolean;
  on_hand: number;
  reserved: number;
}

interface ActiveReservationRow {
  id: string;
  checkout_id: string;
  order_id: string | null;
  inventory_level_id: string;
  variant_id: string;
  quantity: number;
}

/** Locks levels by id and/or by variant, all in one statement, in id order. */
async function lockLevels(
  tx: Tx,
  scope: { levelIds: string[]; variantIds: string[] },
): Promise<Map<string, LockedLevelRow>> {
  const conditions: Prisma.Sql[] = [];
  if (scope.levelIds.length) conditions.push(Prisma.sql`l.id IN (${Prisma.join(scope.levelIds)})`);
  if (scope.variantIds.length) {
    conditions.push(Prisma.sql`ii.variant_id IN (${Prisma.join(scope.variantIds)})`);
  }
  if (conditions.length === 0) return new Map();
  const rows = await tx.$queryRaw<LockedLevelRow[]>`
    SELECT l.id, l.inventory_item_id, ii.variant_id, v.sku, l.location_id,
           loc.code AS location_code, loc.is_active AS location_active, l.on_hand, l.reserved
    FROM inventory_levels l
    JOIN inventory_items ii ON ii.id = l.inventory_item_id
    JOIN variants v ON v.id = ii.variant_id
    JOIN locations loc ON loc.id = l.location_id
    WHERE ${Prisma.join(conditions, ' OR ')}
    ORDER BY l.id
    FOR UPDATE OF l`;
  return new Map(rows.map((row) => [row.id, row]));
}

async function addReserved(tx: Tx, levelId: string, units: number): Promise<void> {
  await tx.$executeRaw`
    UPDATE inventory_levels SET reserved = reserved + ${units}, updated_at = now()
    WHERE id = ${levelId}`;
}

async function markReleased(tx: Tx, ids: string[], reason: ReleaseReason): Promise<void> {
  if (ids.length === 0) return;
  await tx.inventoryReservation.updateMany({
    where: { id: { in: ids } },
    data: { status: 'RELEASED', releasedAt: new Date(), releaseReason: reason },
  });
}

/** Gives back the units of already-locked reservations whose levels are locked too. */
async function giveBack(
  tx: Tx,
  reservations: ActiveReservationRow[],
  levels: Map<string, LockedLevelRow>,
): Promise<void> {
  const perLevel = new Map<string, number>();
  for (const r of reservations) {
    perLevel.set(r.inventory_level_id, (perLevel.get(r.inventory_level_id) ?? 0) + r.quantity);
  }
  for (const [levelId, units] of perLevel) {
    // The CHECK (reserved >= 0) catches a reserved count that ever drifted
    // below its reservations; this call then fails loudly instead of hiding it.
    await addReserved(tx, levelId, -units);
    const level = levels.get(levelId);
    if (level) level.reserved -= units;
  }
}

export interface ReleaseResult {
  reservationIds: string[];
  variantIds: string[];
  checkoutIds: string[];
  orderIds: string[];
  units: number;
}

function summarize(rows: ActiveReservationRow[]): ReleaseResult {
  return {
    reservationIds: rows.map((r) => r.id),
    variantIds: [...new Set(rows.map((r) => r.variant_id))],
    checkoutIds: [...new Set(rows.map((r) => r.checkout_id))],
    orderIds: [...new Set(rows.flatMap((r) => (r.order_id ? [r.order_id] : [])))],
    units: rows.reduce((sum, r) => sum + r.quantity, 0),
  };
}

export interface ReserveResult {
  /** True when the existing reservations already matched and were only extended. */
  extended: boolean;
  reservedVariantIds: string[];
  reservedUnits: number;
  released: ReleaseResult;
}

/**
 * Makes this checkout's ACTIVE reservations exactly cover `lines`, held until
 * `expiresAt`. If they already do, only the expiry moves. Otherwise the old
 * ones are given back and the lines are allocated afresh — inside the same
 * transaction, so the checkout's own units count as available and nothing is
 * lost if allocation fails (InsufficientStockError rolls the release back).
 *
 * `trackedVariantIds` lists the lines that need stock; an untracked variant
 * (stock not managed) is sold without a reservation.
 *
 * Allocation per line: the location that can ship the whole line on its own
 * (most available first — one box from one warehouse), else greedily across
 * locations, most available first. Inactive locations are never used.
 */
export async function reserveForCheckout(
  tx: Tx,
  input: {
    checkoutId: string;
    lines: ReservationRequest[];
    trackedVariantIds: ReadonlySet<string>;
    expiresAt: Date;
  },
): Promise<ReserveResult> {
  const wanted = new Map<string, number>();
  for (const line of input.lines) {
    if (!input.trackedVariantIds.has(line.variantId)) continue;
    wanted.set(line.variantId, (wanted.get(line.variantId) ?? 0) + line.quantity);
  }

  const existing = await tx.$queryRaw<ActiveReservationRow[]>`
    SELECT id, checkout_id, order_id, inventory_level_id, variant_id, quantity
    FROM inventory_reservations
    WHERE checkout_id = ${input.checkoutId} AND status = 'ACTIVE'
    ORDER BY id
    FOR UPDATE`;

  const held = new Map<string, number>();
  for (const r of existing) held.set(r.variant_id, (held.get(r.variant_id) ?? 0) + r.quantity);
  const unchanged =
    held.size === wanted.size && [...wanted].every(([id, qty]) => held.get(id) === qty);
  if (unchanged) {
    if (existing.length > 0) {
      await tx.inventoryReservation.updateMany({
        where: { id: { in: existing.map((r) => r.id) } },
        data: { expiresAt: input.expiresAt },
      });
    }
    return { extended: true, reservedVariantIds: [], reservedUnits: 0, released: summarize([]) };
  }

  const levels = await lockLevels(tx, {
    levelIds: existing.map((r) => r.inventory_level_id),
    variantIds: [...wanted.keys()],
  });
  await giveBack(tx, existing, levels);
  await markReleased(
    tx,
    existing.map((r) => r.id),
    'rereserved',
  );

  const byVariant = new Map<string, LockedLevelRow[]>();
  for (const level of levels.values()) {
    if (!level.location_active) continue;
    const list = byVariant.get(level.variant_id) ?? [];
    list.push(level);
    byVariant.set(level.variant_id, list);
  }

  const shortages: Shortage[] = [];
  const allocations: Array<{ levelId: string; variantId: string; quantity: number }> = [];
  for (const [variantId, quantity] of wanted) {
    const candidates = (byVariant.get(variantId) ?? [])
      .map((level) => ({ level, available: Math.max(0, level.on_hand - level.reserved) }))
      .filter((c) => c.available > 0)
      .sort(
        (a, b) =>
          b.available - a.available || (a.level.location_code < b.level.location_code ? -1 : 1),
      );
    const total = candidates.reduce((sum, c) => sum + c.available, 0);
    if (total < quantity) {
      shortages.push({ variantId, requested: quantity, available: total });
      continue;
    }
    const whole = candidates.find((c) => c.available >= quantity);
    if (whole) {
      allocations.push({ levelId: whole.level.id, variantId, quantity });
      continue;
    }
    let remaining = quantity;
    for (const c of candidates) {
      const take = Math.min(c.available, remaining);
      allocations.push({ levelId: c.level.id, variantId, quantity: take });
      remaining -= take;
      if (remaining === 0) break;
    }
  }
  if (shortages.length > 0) throw new InsufficientStockError(shortages);

  for (const a of allocations) await addReserved(tx, a.levelId, a.quantity);
  if (allocations.length > 0) {
    await tx.inventoryReservation.createMany({
      data: allocations.map((a) => ({
        checkoutId: input.checkoutId,
        inventoryLevelId: a.levelId,
        variantId: a.variantId,
        quantity: a.quantity,
        expiresAt: input.expiresAt,
      })),
    });
  }

  return {
    extended: false,
    reservedVariantIds: [...wanted.keys()],
    reservedUnits: allocations.reduce((sum, a) => sum + a.quantity, 0),
    released: summarize(existing),
  };
}

/** Gives back every ACTIVE reservation of a checkout (its cart changed). */
export async function releaseForCheckout(
  tx: Tx,
  checkoutId: string,
  reason: ReleaseReason,
): Promise<ReleaseResult> {
  const rows = await tx.$queryRaw<ActiveReservationRow[]>`
    SELECT id, checkout_id, order_id, inventory_level_id, variant_id, quantity
    FROM inventory_reservations
    WHERE checkout_id = ${checkoutId} AND status = 'ACTIVE'
    ORDER BY id
    FOR UPDATE`;
  return releaseRows(tx, rows, reason);
}

/** Gives back every ACTIVE reservation held for these orders. */
export async function releaseForOrders(
  tx: Tx,
  orderIds: string[],
  reason: ReleaseReason,
): Promise<ReleaseResult> {
  if (orderIds.length === 0) return summarize([]);
  const rows = await tx.$queryRaw<ActiveReservationRow[]>`
    SELECT id, checkout_id, order_id, inventory_level_id, variant_id, quantity
    FROM inventory_reservations
    WHERE order_id IN (${Prisma.join(orderIds)}) AND status = 'ACTIVE'
    ORDER BY id
    FOR UPDATE`;
  return releaseRows(tx, rows, reason);
}

/**
 * Gives back checkout reservations (no order yet) past `now`, oldest first,
 * at most `limit`. Order reservations are released with their order's
 * cancellation instead, so stock and order status move together.
 * SKIP LOCKED: a reservation some checkout is working on right now is left
 * for that checkout (which will extend or replace it) or the next sweep.
 */
export async function releaseExpired(tx: Tx, now: Date, limit: number): Promise<ReleaseResult> {
  const rows = await tx.$queryRaw<ActiveReservationRow[]>`
    SELECT id, checkout_id, order_id, inventory_level_id, variant_id, quantity
    FROM inventory_reservations
    WHERE status = 'ACTIVE' AND order_id IS NULL AND expires_at < ${now}
    ORDER BY expires_at, id
    LIMIT ${limit}
    FOR UPDATE SKIP LOCKED`;
  return releaseRows(tx, rows, 'expired');
}

async function releaseRows(
  tx: Tx,
  rows: ActiveReservationRow[],
  reason: ReleaseReason,
): Promise<ReleaseResult> {
  if (rows.length === 0) return summarize([]);
  const levels = await lockLevels(tx, {
    levelIds: [...new Set(rows.map((r) => r.inventory_level_id))],
    variantIds: [],
  });
  await giveBack(tx, rows, levels);
  await markReleased(
    tx,
    rows.map((r) => r.id),
    reason,
  );
  return summarize(rows);
}

/**
 * Hands a checkout's reservations to the order just placed from it and holds
 * them for the payment window. Returns how many rows moved.
 */
export async function attachToOrder(
  tx: Tx,
  input: { checkoutId: string; orderId: string; expiresAt: Date },
): Promise<number> {
  const result = await tx.inventoryReservation.updateMany({
    where: { checkoutId: input.checkoutId, status: 'ACTIVE' },
    data: { orderId: input.orderId, expiresAt: input.expiresAt },
  });
  return result.count;
}

/** Units of one level committed to a paid order, with what the ledger needs to record the sale. */
export interface CommittedLevel {
  levelId: string;
  inventoryItemId: string;
  variantId: string;
  sku: string;
  locationId: string;
  locationCode: string;
  /** The level's stock under the lock, before the sale. */
  stockBefore: number;
  units: number;
}

export interface CommitResult {
  reservationIds: string[];
  variantIds: string[];
  units: number;
  levels: CommittedLevel[];
}

/**
 * Payment arrived (M6): turns the order's ACTIVE reservations into COMMITTED
 * ones and gives their units back from `reserved`. The levels stay locked for
 * the rest of the caller's transaction, which must then record the SALE in
 * inventory-ledger.ts (recordSale) so on_hand falls by the same units before
 * anything else can see the level. Together: available stock is unchanged by
 * a payment — the units were already unavailable while held.
 *
 * Locks reservations, then levels in one id-ordered statement, as every
 * other function here does.
 */
export async function commitForOrder(tx: Tx, orderId: string): Promise<CommitResult> {
  const rows = await tx.$queryRaw<ActiveReservationRow[]>`
    SELECT id, checkout_id, order_id, inventory_level_id, variant_id, quantity
    FROM inventory_reservations
    WHERE order_id = ${orderId} AND status = 'ACTIVE'
    ORDER BY id
    FOR UPDATE`;
  if (rows.length === 0) return { reservationIds: [], variantIds: [], units: 0, levels: [] };

  const levels = await lockLevels(tx, {
    levelIds: [...new Set(rows.map((r) => r.inventory_level_id))],
    variantIds: [],
  });
  const stockBefore = new Map([...levels.values()].map((l) => [l.id, l.on_hand]));
  await giveBack(tx, rows, levels);
  await tx.inventoryReservation.updateMany({
    where: { id: { in: rows.map((r) => r.id) } },
    data: { status: 'COMMITTED', committedAt: new Date() },
  });

  const perLevel = new Map<string, number>();
  for (const r of rows) {
    perLevel.set(r.inventory_level_id, (perLevel.get(r.inventory_level_id) ?? 0) + r.quantity);
  }
  return {
    reservationIds: rows.map((r) => r.id),
    variantIds: [...new Set(rows.map((r) => r.variant_id))],
    units: rows.reduce((sum, r) => sum + r.quantity, 0),
    levels: [...perLevel].map(([levelId, units]) => {
      const level = levels.get(levelId)!;
      return {
        levelId,
        inventoryItemId: level.inventory_item_id,
        variantId: level.variant_id,
        sku: level.sku,
        locationId: level.location_id,
        locationCode: level.location_code,
        stockBefore: stockBefore.get(levelId)!,
        units,
      };
    }),
  };
}
