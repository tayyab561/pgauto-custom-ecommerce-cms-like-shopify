import { createHash } from 'node:crypto';
import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { parse } from 'csv-parse/sync';
import type { Prisma } from '@pgautohub/db';
import {
  type Actor,
  type ListSyncRunsQuery,
  type SupplierProfileConfig,
  type SyncAnomaly,
  JOB_NAMES,
  QUEUE_NAMES,
  normalizeMpn,
  requiredSupplierColumns,
  slugify,
  unescapeCsvCell,
} from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { StorageService } from '../common/storage.service';
import { QueueService } from '../common/queue.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AuditService } from '../audit/audit.service';
import { SupplierProfilesService } from './supplier-profiles.service';
import { changeLevel, lockOrCreateLevel } from './inventory-ledger';
import {
  type CandidateVariant,
  type CostChangePlan,
  type MatchContext,
  type SyncDiff,
  diffSupplierRows,
  lookupKeys,
  parseSupplierRows,
} from './supplier-matcher';

type Db = Prisma.TransactionClient;

/** An apply that tripped an anomaly check on re-diff. Nothing was written. */
class SyncHaltedError extends Error {
  constructor(readonly anomalies: SyncAnomaly[]) {
    super(`Sync halted: ${anomalies.map((a) => a.code).join(', ')}`);
    this.name = 'SyncHaltedError';
  }
}

/** One sync apply or rollback may touch every SKU of a supplier; give it room. */
const APPLY_TX = { timeout: 120_000, maxWait: 10_000 };

/**
 * Supplier stock sync (the M4 flagship).
 *
 * Mirrors the CSV import's two phases (catalog/import.service.ts), with the
 * guarantees architecture.md puts first:
 *
 * 1. Dry run always. `analyze` writes only the run's report. A run whose diff
 *    trips any anomaly check is HALTED, and a halted run can never be
 *    applied — there is no override, in the API or in the job payload.
 * 2. One supplier only. The matcher is handed only this supplier's links and
 *    the levels at locations this supplier owns, refuses variants another
 *    supplier carries, and a database trigger rejects any ledger row a run
 *    writes at another supplier's location.
 * 3. Every change is a ledger row. `apply` is one transaction: re-diff against
 *    locked rows, re-check anomalies, write stock + ledger + audit together.
 *    `rollback` reverses a run with compensating ledger rows.
 *
 * State moves by compare-and-set (PREVIEW_READY → APPLYING, APPLIED →
 * ROLLING_BACK), so a double click or a forged job cannot apply or roll back
 * a run twice, or one nobody confirmed.
 */
@Injectable()
export class SupplierSyncService {
  private readonly logger = new Logger(SupplierSyncService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly storage: StorageService,
    private readonly queue: QueueService,
    private readonly audit: AuditService,
    private readonly events: DomainEventsService,
    private readonly profiles: SupplierProfilesService,
  ) {}

  /** Stores the upload and queues the dry run; returns immediately. */
  async start(actor: Actor, supplierId: string, file: { originalname: string; buffer: Buffer }) {
    this.authz.require(actor, 'supplier:sync');
    if (file.buffer.length === 0) throw new BadRequestException('File is empty');

    const { supplier } = await this.profiles.loadForSync(supplierId);
    if (!supplier.isActive) throw new BadRequestException(`Supplier ${supplier.code} is inactive`);

    const key = `supplier-sync/${supplier.code.toLowerCase()}/${Date.now()}-${slugify(file.originalname) || 'file'}.csv`;
    await this.storage.put(key, file.buffer, 'text/csv');

    const run = await this.prisma.supplierSyncRun.create({
      data: {
        supplierId,
        filename: file.originalname.slice(0, 255),
        storageKey: key,
        checksum: createHash('sha256').update(file.buffer).digest('hex'),
        status: 'ANALYZING',
        actorId: actor.type === 'SYSTEM' ? null : actor.id,
        actorEmail: actor.type === 'SYSTEM' ? `system:${actor.reason}` : actor.email,
      },
    });
    await this.queue.enqueue(QUEUE_NAMES.supplierSync, JOB_NAMES.analyzeSupplierSync, {
      syncRunId: run.id,
    });
    return run;
  }

  /** Worker step: the dry run. Writes the report and nothing else. */
  async analyze(syncRunId: string) {
    const run = await this.prisma.supplierSyncRun.findUnique({ where: { id: syncRunId } });
    if (!run) throw new NotFoundException(`Sync run ${syncRunId} not found`);
    // FAILED is allowed so a retry after a transient storage error can finish.
    if (run.status !== 'ANALYZING' && run.status !== 'FAILED') {
      throw new BadRequestException(`Cannot analyze a sync run in state ${run.status}`);
    }

    let diff: SyncDiff;
    try {
      const { config, ownedLocations } = await this.profiles.loadForSync(run.supplierId);
      const raw = this.parseCsv(await this.storage.get(run.storageKey), config);
      const { parsed, errors } = parseSupplierRows(raw, config);
      const ctx = await this.loadContext(
        this.prisma,
        run.supplierId,
        config,
        ownedLocations,
        parsed,
      );
      diff = diffSupplierRows(parsed, errors, ctx, raw.length);
    } catch (err) {
      await this.markFailed(syncRunId, String(err));
      // A file that can't be read won't read better on retry.
      if (err instanceof BadRequestException) {
        return this.prisma.supplierSyncRun.findUniqueOrThrow({ where: { id: syncRunId } });
      }
      throw err;
    }

    const halted = diff.anomalies.length > 0;
    const updated = await this.prisma.supplierSyncRun.update({
      where: { id: syncRunId },
      data: {
        status: halted ? 'HALTED' : 'PREVIEW_READY',
        ...diff.counts,
        anomalies: halted ? (diff.anomalies as unknown as object) : undefined,
        report: this.report(diff),
        failureNote: null,
      },
    });

    this.events.emit('sync.analyzed', {
      syncRunId,
      supplierId: run.supplierId,
      changedCount: diff.counts.changedCount,
      errorCount: diff.counts.errorCount,
    });
    if (halted) this.announceHalt(syncRunId, run.supplierId, diff.anomalies);
    return updated;
  }

  /** Operator confirms the preview; this queues the write. */
  async requestApply(actor: Actor, syncRunId: string) {
    this.authz.require(actor, 'supplier:sync');
    await this.findOrThrow(syncRunId);

    const claimed = await this.prisma.supplierSyncRun.updateMany({
      where: { id: syncRunId, status: 'PREVIEW_READY' },
      data: { status: 'APPLYING' },
    });
    if (claimed.count === 0) {
      const current = await this.findOrThrow(syncRunId);
      throw new BadRequestException(
        current.status === 'HALTED'
          ? 'This run was halted by an anomaly check and can never be applied. Fix the file and upload it again.'
          : `Cannot apply a sync run in state ${current.status}`,
      );
    }
    // One attempt, as import apply: a failed apply is FAILED and re-uploaded.
    await this.queue.enqueue(
      QUEUE_NAMES.supplierSync,
      JOB_NAMES.applySupplierSync,
      { syncRunId, actorId: actor.type === 'SYSTEM' ? null : actor.id },
      { attempts: 1 },
    );
    return this.findOrThrow(syncRunId);
  }

  /** Worker step: one transaction that re-diffs, re-checks and writes. */
  async apply(syncRunId: string, actor: Actor) {
    const run = await this.findOrThrow(syncRunId);
    if (run.status !== 'APPLYING') {
      throw new BadRequestException(`Cannot apply a sync run in state ${run.status}`);
    }

    try {
      this.authz.require(actor, 'supplier:sync');
      const { supplier, config, ownedLocations } = await this.profiles.loadForSync(run.supplierId);
      if (!supplier.isActive)
        throw new BadRequestException(`Supplier ${supplier.code} is inactive`);
      const raw = this.parseCsv(await this.readVerified(run), config);
      const { parsed, errors } = parseSupplierRows(raw, config);

      const outcome = await this.prisma.$transaction(async (tx) => {
        await this.lockSupplier(tx, run.supplierId);

        // A newer file already applied: applying this older one would move
        // stock backwards in time.
        const newer = await tx.supplierSyncRun.findFirst({
          where: {
            supplierId: run.supplierId,
            status: 'APPLIED',
            createdAt: { gt: run.createdAt },
          },
          select: { id: true },
        });
        if (newer) {
          throw new BadRequestException(`Superseded: newer run ${newer.id} is already applied`);
        }

        const ownedIds = [...ownedLocations.values()].map((l) => l.id);
        await tx.$queryRaw`
          SELECT id FROM inventory_levels WHERE location_id = ANY(${ownedIds}::text[])
          ORDER BY id FOR UPDATE`;

        // Re-diff against the locked rows rather than trusting the preview:
        // stock may have moved since, and the anomaly check must see now.
        const ctx = await this.loadContext(tx, run.supplierId, config, ownedLocations, parsed);
        const diff = diffSupplierRows(parsed, errors, ctx, raw.length);
        if (diff.anomalies.length > 0) throw new SyncHaltedError(diff.anomalies);

        const now = new Date();
        for (const plan of diff.supplierProducts) {
          const data = {
            supplierMpn: plan.supplierMpn,
            supplierTitle: plan.supplierTitle,
            variantId: plan.variantId,
            ...(plan.costMinor !== undefined ? { costMinor: plan.costMinor } : {}),
            lastSyncedAt: now,
            lastSyncSource: `sync:${syncRunId}`,
          };
          await tx.supplierProduct.upsert({
            where: {
              supplierId_supplierSku: { supplierId: run.supplierId, supplierSku: plan.supplierSku },
            },
            create: { supplierId: run.supplierId, supplierSku: plan.supplierSku, ...data },
            update: data,
          });
        }

        const entries = [];
        for (const change of diff.levelChanges) {
          const inventoryItemId =
            change.inventoryItemId ??
            (
              await tx.inventoryItem.upsert({
                where: { variantId: change.variantId },
                create: { variantId: change.variantId },
                update: {},
              })
            ).id;
          const level = await lockOrCreateLevel(tx, inventoryItemId, change.locationId);
          const entry = await changeLevel(tx, {
            level,
            inventoryItemId,
            variantId: change.variantId,
            sku: change.sku,
            locationId: change.locationId,
            locationCode: change.locationCode,
            toOnHand: change.to,
            reason: 'SUPPLIER_SYNC',
            syncRunId,
            note: `${supplier.code} sync ${run.filename}`,
            actor,
          });
          entries.push({ entry, from: level.onHand });
        }

        const saved = await tx.supplierSyncRun.update({
          where: { id: syncRunId },
          data: {
            status: 'APPLIED',
            ...diff.counts,
            report: this.report(diff),
            appliedAt: now,
            failureNote: null,
          },
        });
        await this.audit.record(
          {
            actor,
            action: 'supplier_sync.applied',
            subjectType: 'supplier_sync_run',
            subjectId: syncRunId,
            after: {
              supplierCode: supplier.code,
              filename: run.filename,
              levelChanges: diff.levelChanges.length,
              costChanges: diff.costChanges.length,
              ledgerEntries: entries.length,
            },
          },
          tx,
        );
        return { saved, entries, diff };
      }, APPLY_TX);

      for (const { entry, from } of outcome.entries) {
        this.events.emit('inventory.changed', {
          variantId: entry.variantId,
          sku: entry.sku,
          locationCode: entry.locationCode,
          beforeOnHand: from,
          afterOnHand: entry.onHandAfter,
          reason: 'supplier_sync',
          ledgerEntryId: entry.id,
          syncRunId,
        });
      }
      this.events.emit('sync.applied', {
        syncRunId,
        supplierId: run.supplierId,
        changedCount: outcome.diff.counts.changedCount,
      });
      return outcome.saved;
    } catch (err) {
      if (err instanceof SyncHaltedError) {
        await this.prisma.supplierSyncRun.updateMany({
          where: { id: syncRunId, status: 'APPLYING' },
          data: { status: 'HALTED', anomalies: err.anomalies as unknown as object },
        });
        this.announceHalt(syncRunId, run.supplierId, err.anomalies);
      } else {
        await this.markFailed(syncRunId, String(err));
      }
      throw err;
    }
  }

  /** Operator asks to undo an applied run; this queues the compensating write. */
  async requestRollback(actor: Actor, syncRunId: string) {
    this.authz.require(actor, 'supplier:sync');
    const run = await this.findOrThrow(syncRunId);
    await this.assertLatestApplied(this.prisma, run);

    const claimed = await this.prisma.supplierSyncRun.updateMany({
      where: { id: syncRunId, status: 'APPLIED' },
      data: { status: 'ROLLING_BACK' },
    });
    if (claimed.count === 0) {
      const current = await this.findOrThrow(syncRunId);
      throw new BadRequestException(`Cannot roll back a sync run in state ${current.status}`);
    }
    await this.queue.enqueue(
      QUEUE_NAMES.supplierSync,
      JOB_NAMES.rollbackSupplierSync,
      { syncRunId, actorId: actor.type === 'SYSTEM' ? null : actor.id },
      { attempts: 1 },
    );
    return this.findOrThrow(syncRunId);
  }

  /**
   * Worker step: reverse every ledger row the run wrote, with new rows. The
   * originals stay; the ledger shows both. If stock has since dropped below
   * what the reversal would remove, the level stops at zero and the row
   * records the delta actually applied.
   */
  async rollback(syncRunId: string, actor: Actor) {
    const run = await this.findOrThrow(syncRunId);
    if (run.status !== 'ROLLING_BACK') {
      throw new BadRequestException(`Cannot roll back a sync run in state ${run.status}`);
    }

    try {
      this.authz.require(actor, 'supplier:sync');
      const supplier = await this.prisma.supplier.findUniqueOrThrow({
        where: { id: run.supplierId },
      });

      const outcome = await this.prisma.$transaction(async (tx) => {
        await this.lockSupplier(tx, run.supplierId);
        await this.assertLatestApplied(tx, run);

        const originals = await tx.inventoryLedgerEntry.findMany({
          where: { syncRunId, reason: 'SUPPLIER_SYNC' },
          orderBy: { createdAt: 'asc' },
        });
        // Take every level lock up front in id order, the order reservations and
        // payments use, so a rollback can't deadlock against a checkout. The
        // per-row lockOrCreateLevel below then re-locks rows this tx already holds.
        const touchedLocations = [...new Set(originals.map((o) => o.locationId))];
        const touchedItems = [...new Set(originals.map((o) => o.inventoryItemId))];
        if (originals.length > 0) {
          await tx.$queryRaw`
            SELECT id FROM inventory_levels
            WHERE location_id = ANY(${touchedLocations}::text[])
              AND inventory_item_id = ANY(${touchedItems}::text[])
            ORDER BY id FOR UPDATE`;
        }
        const reversed = [];
        for (const original of originals) {
          const level = await lockOrCreateLevel(tx, original.inventoryItemId, original.locationId);
          const toOnHand = Math.max(0, level.onHand - original.delta);
          if (toOnHand === level.onHand) continue;
          const entry = await changeLevel(tx, {
            level,
            inventoryItemId: original.inventoryItemId,
            variantId: original.variantId,
            sku: original.sku,
            locationId: original.locationId,
            locationCode: original.locationCode,
            toOnHand,
            reason: 'SYNC_ROLLBACK',
            syncRunId,
            reversesEntryId: original.id,
            note: `rollback of ${supplier.code} sync ${run.filename}`,
            actor,
          });
          reversed.push({ entry, from: level.onHand });
        }

        // Costs go back too, but only where nothing has changed them since.
        const costChanges = ((run.report as { costChanges?: CostChangePlan[] } | null)
          ?.costChanges ?? []) as CostChangePlan[];
        let costsRestored = 0;
        for (const change of costChanges) {
          const restored = await tx.supplierProduct.updateMany({
            where: {
              supplierId: run.supplierId,
              supplierSku: change.supplierSku,
              costMinor: change.to,
            },
            data: { costMinor: change.from, lastSyncSource: `rollback:${syncRunId}` },
          });
          costsRestored += restored.count;
        }

        const saved = await tx.supplierSyncRun.update({
          where: { id: syncRunId },
          data: { status: 'ROLLED_BACK', rolledBackAt: new Date(), failureNote: null },
        });
        await this.audit.record(
          {
            actor,
            action: 'supplier_sync.rolled_back',
            subjectType: 'supplier_sync_run',
            subjectId: syncRunId,
            after: {
              supplierCode: supplier.code,
              reversedEntries: reversed.length,
              originalEntries: originals.length,
              costsRestored,
            },
          },
          tx,
        );
        return { saved, reversed };
      }, APPLY_TX);

      for (const { entry, from } of outcome.reversed) {
        this.events.emit('inventory.changed', {
          variantId: entry.variantId,
          sku: entry.sku,
          locationCode: entry.locationCode,
          beforeOnHand: from,
          afterOnHand: entry.onHandAfter,
          reason: 'sync_rollback',
          ledgerEntryId: entry.id,
          syncRunId,
        });
      }
      this.events.emit('sync.rolled_back', {
        syncRunId,
        supplierId: run.supplierId,
        reversedCount: outcome.reversed.length,
      });
      return outcome.saved;
    } catch (err) {
      // The transaction rolled back, so the run is still applied as it was.
      await this.prisma.supplierSyncRun.updateMany({
        where: { id: syncRunId, status: 'ROLLING_BACK' },
        data: { status: 'APPLIED', failureNote: `Rollback failed: ${String(err)}`.slice(0, 500) },
      });
      throw err;
    }
  }

  async markFailed(syncRunId: string, note: string): Promise<void> {
    await this.prisma.supplierSyncRun.updateMany({
      where: { id: syncRunId, status: { in: ['ANALYZING', 'APPLYING', 'FAILED'] } },
      data: { status: 'FAILED', failureNote: note.slice(0, 500) },
    });
  }

  /** A rollback job whose requester can no longer act: put the run back as it was. */
  async abandonRollback(syncRunId: string, note: string): Promise<void> {
    await this.prisma.supplierSyncRun.updateMany({
      where: { id: syncRunId, status: 'ROLLING_BACK' },
      data: { status: 'APPLIED', failureNote: `Rollback refused: ${note}`.slice(0, 500) },
    });
  }

  async get(actor: Actor, syncRunId: string) {
    this.authz.require(actor, 'supplier:read');
    return this.findOrThrow(syncRunId);
  }

  /** Run history without the (large) report; a fixed number of queries. */
  async list(actor: Actor, query: ListSyncRunsQuery) {
    this.authz.require(actor, 'supplier:read');
    const where: Prisma.SupplierSyncRunWhereInput = {
      ...(query.supplierId ? { supplierId: query.supplierId } : {}),
      ...(query.status ? { status: query.status } : {}),
    };
    const [total, items] = await this.prisma.$transaction([
      this.prisma.supplierSyncRun.count({ where }),
      this.prisma.supplierSyncRun.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (query.page - 1) * query.perPage,
        take: query.perPage,
        omit: { report: true },
        include: { supplier: { select: { id: true, code: true, name: true } } },
      }),
    ]);
    return { items, total, page: query.page, perPage: query.perPage };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /**
   * The stored file, refused unless it is byte-for-byte the one that was
   * uploaded and previewed: apply must act on what the owner approved.
   */
  private async readVerified(run: { storageKey: string; checksum: string }): Promise<Buffer> {
    const buffer = await this.storage.get(run.storageKey);
    const actual = createHash('sha256').update(buffer).digest('hex');
    if (actual !== run.checksum) {
      throw new BadRequestException(
        'The stored sync file no longer matches the previewed upload (checksum mismatch)',
      );
    }
    return buffer;
  }

  private async findOrThrow(syncRunId: string) {
    const run = await this.prisma.supplierSyncRun.findUnique({ where: { id: syncRunId } });
    if (!run) throw new NotFoundException('Sync run not found');
    return run;
  }

  /** Serializes apply and rollback per supplier for the rest of the transaction. */
  private async lockSupplier(tx: Db, supplierId: string): Promise<void> {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`supplier-sync:${supplierId}`}))::text`;
  }

  /** Only the most recent applied run of a supplier can be undone. */
  private async assertLatestApplied(
    db: Db,
    run: { id: string; supplierId: string; appliedAt: Date | null },
  ): Promise<void> {
    if (!run.appliedAt) return;
    const later = await db.supplierSyncRun.findFirst({
      where: {
        supplierId: run.supplierId,
        status: { in: ['APPLIED', 'APPLYING', 'ROLLING_BACK'] },
        id: { not: run.id },
        OR: [{ appliedAt: { gt: run.appliedAt } }, { status: 'APPLYING' }],
      },
      select: { id: true, status: true },
    });
    if (later) {
      throw new BadRequestException(
        `Run ${later.id} (${later.status}) is newer; roll that back first, latest first`,
      );
    }
  }

  private announceHalt(syncRunId: string, supplierId: string, anomalies: SyncAnomaly[]) {
    // The alert. Email arrives with Resend in M7; until then the event and
    // this warning are what the admin and logs see.
    this.logger.warn(
      `Sync run ${syncRunId} HALTED — nothing written. ${anomalies.map((a) => a.message).join('; ')}`,
    );
    this.events.emit('sync.halted', {
      syncRunId,
      supplierId,
      anomalies: anomalies.map((a) => a.code),
    });
  }

  private report(diff: SyncDiff): object {
    return {
      rows: diff.rows,
      levelChanges: diff.levelChanges,
      costChanges: diff.costChanges,
      missing: diff.missing,
      stats: diff.stats,
      anomalies: diff.anomalies,
    } as unknown as object;
  }

  private parseCsv(buffer: Buffer, config: SupplierProfileConfig): Array<Record<string, string>> {
    let rows: Array<Record<string, string>>;
    try {
      rows = parse(buffer, {
        columns: (header: string[]) => header.map((h) => h.trim().toLowerCase()),
        skip_empty_lines: true,
        trim: true,
        relax_column_count: true,
        bom: true,
        cast: (value: string) => unescapeCsvCell(value),
      }) as Array<Record<string, string>>;
    } catch (err) {
      throw new BadRequestException(`Could not parse CSV: ${String(err)}`);
    }
    if (rows.length === 0) throw new BadRequestException('File contains no data rows');
    const header = Object.keys(rows[0]!);
    const missing = requiredSupplierColumns(config).filter((column) => !header.includes(column));
    if (missing.length > 0) {
      throw new BadRequestException(
        `File is missing column(s) ${missing.join(', ')} required by the ${config.format} profile`,
      );
    }
    return rows;
  }

  /**
   * Everything the matcher may see, and nothing more: THIS supplier's
   * supplier_products, the candidate variants the file names, which of those
   * another supplier carries, and the levels at this supplier's locations.
   */
  private async loadContext(
    db: Db,
    supplierId: string,
    config: SupplierProfileConfig,
    ownedLocations: Map<string, { id: string; code: string }>,
    parsed: Parameters<typeof lookupKeys>[0],
  ): Promise<MatchContext> {
    const links = await db.supplierProduct.findMany({
      where: { supplierId },
      select: { supplierSku: true, variantId: true, costMinor: true },
    });
    const { mpns, skus } = lookupKeys(parsed, config);
    const linkedIds = links.flatMap((l) => (l.variantId ? [l.variantId] : []));

    const candidates = await db.$queryRaw<
      Array<{ id: string; sku: string; mpn: string | null; inventory_item_id: string | null }>
    >`
      SELECT v.id, v.sku, v.mpn, ii.id AS inventory_item_id
      FROM variants v
      LEFT JOIN inventory_items ii ON ii.variant_id = v.id
      WHERE upper(btrim(v.mpn)) = ANY(${mpns}::text[])
         OR v.sku = ANY(${skus}::text[])
         OR v.id = ANY(${linkedIds}::text[])`;

    const variants: CandidateVariant[] = candidates.map((c) => ({
      id: c.id,
      sku: c.sku,
      mpn: c.mpn,
      inventoryItemId: c.inventory_item_id,
    }));
    const variantsByMpn = new Map<string, CandidateVariant[]>();
    for (const variant of variants) {
      if (!variant.mpn) continue;
      const key = normalizeMpn(variant.mpn);
      variantsByMpn.set(key, [...(variantsByMpn.get(key) ?? []), variant]);
    }

    const others = await db.supplierProduct.findMany({
      where: {
        supplierId: { not: supplierId },
        variantId: { in: variants.map((v) => v.id) },
      },
      select: { variantId: true },
    });

    const levels = await db.inventoryLevel.findMany({
      where: { locationId: { in: [...ownedLocations.values()].map((l) => l.id) } },
      select: { onHand: true, locationId: true, inventoryItem: { select: { variantId: true } } },
    });

    return {
      config,
      ownedLocations,
      links: new Map(
        links.map((l) => [l.supplierSku, { variantId: l.variantId, costMinor: l.costMinor }]),
      ),
      variantsById: new Map(variants.map((v) => [v.id, v])),
      variantsByMpn,
      variantsBySku: new Map(variants.map((v) => [v.sku, v])),
      otherSuppliersVariants: new Set(others.flatMap((o) => (o.variantId ? [o.variantId] : []))),
      levels: new Map(
        levels.map((l) => [`${l.inventoryItem.variantId}:${l.locationId}`, { onHand: l.onHand }]),
      ),
    };
  }
}
