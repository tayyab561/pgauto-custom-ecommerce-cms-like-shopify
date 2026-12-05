import type { Prisma } from '@pgautohub/db';
import type { Actor } from '@pgautohub/shared';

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
  reason: 'ADJUSTMENT' | 'SUPPLIER_SYNC' | 'SYNC_ROLLBACK';
  syncRunId?: string;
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
      reversesEntryId: change.reversesEntryId ?? null,
      note: change.note?.slice(0, 500) ?? null,
      actorType: actor.type,
      actorId: actor.type === 'SYSTEM' ? null : actor.id,
      actorEmail: actor.type === 'SYSTEM' ? `system:${actor.reason}` : actor.email,
    },
  });
}
