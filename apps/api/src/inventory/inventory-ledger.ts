import type { Prisma } from '@pgautohub/db';
import type { Actor } from '@pgautohub/shared';
import type { CommitResult } from './inventory-reservations';

/**
 * The only code that writes `inventory_levels.on_hand` (the seed aside).
 *
 * Every change goes through `changeLevel`, which updates the level and
 * inserts its ledger row with the same transaction client, so a stock change
 * and its record commit or roll back together and on_hand always equals the
 * sum of the level's ledger deltas. `inventory-ledger.test.ts` fails if any
 * other file in src/ writes a level.
 */

type Tx = Prisma.TransactionClient;

export interface LockedLevel {
  id: string;
  onHand: number;
}

/**
 * Locks the level row for this item at this location (SELECT … FOR UPDATE),
 * creating it at zero first if it does not exist. A new level needs no ledger
 * row: zero is the sum of no deltas.
 */
export async function lockOrCreateLevel(
  tx: Tx,
  inventoryItemId: string,
  locationId: string,
): Promise<LockedLevel> {
  const lock = () => tx.$queryRaw<Array<{ id: string; on_hand: number }>>`
    SELECT id, on_hand FROM inventory_levels
    WHERE inventory_item_id = ${inventoryItemId} AND location_id = ${locationId}
    FOR UPDATE`;

  let rows = await lock();
  if (rows.length === 0) {
    // ON CONFLICT DO NOTHING: a concurrent creator wins harmlessly, and the
    // lock below then waits for it.
    await tx.$executeRaw`
      INSERT INTO inventory_levels (id, inventory_item_id, location_id, on_hand, reserved, created_at, updated_at)
      VALUES (gen_random_uuid()::text, ${inventoryItemId}, ${locationId}, 0, 0, now(), now())
      ON CONFLICT (inventory_item_id, location_id) DO NOTHING`;
    rows = await lock();
  }
  const row = rows[0]!;
  return { id: row.id, onHand: row.on_hand };
}

export interface LevelChange {
  level: LockedLevel;
  inventoryItemId: string;
  variantId: string;
  sku: string;
  locationId: string;
  locationCode: string;
  toOnHand: number;
  reason: 'ADJUSTMENT' | 'SUPPLIER_SYNC' | 'SYNC_ROLLBACK' | 'SALE' | 'RESTOCK';
  syncRunId?: string;
  /** Required for SALE and RESTOCK (a database CHECK holds it), absent otherwise. */
  orderId?: string;
  reversesEntryId?: string;
  note?: string;
  actor: Actor;
}

/**
 * Sets a locked level's on_hand and appends the ledger row that explains it.
 * The caller must hold the row lock (lockOrCreateLevel) in this transaction.
 */
export async function changeLevel(tx: Tx, change: LevelChange) {
  const { level, actor } = change;
  const delta = change.toOnHand - level.onHand;
  if (delta === 0) throw new Error('changeLevel called with no change');

  await tx.inventoryLevel.update({ where: { id: level.id }, data: { onHand: change.toOnHand } });
  return tx.inventoryLedgerEntry.create({
    data: {
      inventoryItemId: change.inventoryItemId,
      variantId: change.variantId,
      sku: change.sku,
      locationId: change.locationId,
      locationCode: change.locationCode,
      delta,
      onHandAfter: change.toOnHand,
      reason: change.reason,
      syncRunId: change.syncRunId ?? null,
      orderId: change.orderId ?? null,
      reversesEntryId: change.reversesEntryId ?? null,
      note: change.note?.slice(0, 500) ?? null,
      actorType: actor.type,
      actorId: actor.type === 'SYSTEM' ? null : actor.id,
      actorEmail: actor.type === 'SYSTEM' ? `system:${actor.reason}` : actor.email,
    },
  });
}

export interface SaleEntry {
  entryId: string;
  variantId: string;
  sku: string;
  locationCode: string;
  beforeOnHand: number;
  afterOnHand: number;
}

export interface SaleResult {
  entries: SaleEntry[];
  /**
   * Units sold that the level no longer had: a supplier sync lowered on_hand
   * below what was held. on_hand stops at 0 (as a rollback does) and the
   * shortfall is reported so the order can be checked with the supplier.
   */
  shortfalls: Array<{ variantId: string; sku: string; locationCode: string; units: number }>;
}

/**
 * Records a paid order's SALE (M6): on_hand falls by the committed units at
 * each level, one ledger row per level, carrying the order id. The levels
 * were locked by commitForOrder in this same transaction, so `stockBefore`
 * is still the level's on_hand.
 */
export async function recordSale(
  tx: Tx,
  input: { committed: CommitResult; orderId: string; orderNumber: number; actor: Actor },
): Promise<SaleResult> {
  const result: SaleResult = { entries: [], shortfalls: [] };
  for (const level of input.committed.levels) {
    const toOnHand = Math.max(0, level.stockBefore - level.units);
    const short = level.units - (level.stockBefore - toOnHand);
    if (short > 0) {
      result.shortfalls.push({
        variantId: level.variantId,
        sku: level.sku,
        locationCode: level.locationCode,
        units: short,
      });
    }
    // Nothing left to take: no row (a zero delta explains nothing); the
    // shortfall above is the record.
    if (toOnHand === level.stockBefore) continue;
    const entry = await changeLevel(tx, {
      level: { id: level.levelId, onHand: level.stockBefore },
      inventoryItemId: level.inventoryItemId,
      variantId: level.variantId,
      sku: level.sku,
      locationId: level.locationId,
      locationCode: level.locationCode,
      toOnHand,
      reason: 'SALE',
      orderId: input.orderId,
      note: `Order #${input.orderNumber}${short > 0 ? ` (${short} short)` : ''}`,
      actor: input.actor,
    });
    result.entries.push({
      entryId: entry.id,
      variantId: level.variantId,
      sku: level.sku,
      locationCode: level.locationCode,
      beforeOnHand: level.stockBefore,
      afterOnHand: toOnHand,
    });
  }
  return result;
}

export interface RestockLine {
  inventoryItemId: string;
  variantId: string;
  sku: string;
  locationId: string;
  locationCode: string;
  units: number;
}

/**
 * Gives a cancelled order's unshipped units back to the warehouses they were
 * sold from (M7): one RESTOCK row per level, carrying the order id. Locks the
 * levels itself, in id order like every other level lock. The caller decides
 * how many units are due (never more than the order's SALE rows took there).
 */
export async function recordRestock(
  tx: Tx,
  input: { lines: RestockLine[]; orderId: string; orderNumber: number; actor: Actor },
): Promise<SaleEntry[]> {
  const due = input.lines.filter((l) => l.units > 0);
  if (due.length === 0) return [];
  const locked = await tx.$queryRaw<
    Array<{ id: string; inventory_item_id: string; location_id: string; on_hand: number }>
  >`SELECT id, inventory_item_id, location_id, on_hand FROM inventory_levels
    WHERE (inventory_item_id, location_id) IN (
      SELECT * FROM UNNEST(${due.map((l) => l.inventoryItemId)}::text[], ${due.map((l) => l.locationId)}::text[])
    )
    ORDER BY id
    FOR UPDATE`;
  const entries: SaleEntry[] = [];
  for (const line of due) {
    const level = locked.find(
      (l) => l.inventory_item_id === line.inventoryItemId && l.location_id === line.locationId,
    );
    if (!level) continue; // The level was deleted with its location; nothing to give back to.
    const entry = await changeLevel(tx, {
      level: { id: level.id, onHand: level.on_hand },
      inventoryItemId: line.inventoryItemId,
      variantId: line.variantId,
      sku: line.sku,
      locationId: line.locationId,
      locationCode: line.locationCode,
      toOnHand: level.on_hand + line.units,
      reason: 'RESTOCK',
      orderId: input.orderId,
      note: `Order #${input.orderNumber} cancelled before shipping`,
      actor: input.actor,
    });
    entries.push({
      entryId: entry.id,
      variantId: line.variantId,
      sku: line.sku,
      locationCode: line.locationCode,
      beforeOnHand: level.on_hand,
      afterOnHand: level.on_hand + line.units,
    });
    level.on_hand += line.units;
  }
  return entries;
}
