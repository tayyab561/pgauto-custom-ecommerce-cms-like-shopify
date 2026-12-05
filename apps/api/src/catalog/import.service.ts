import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import {
  type Actor,
  type ImportRow,
  JOB_NAMES,
  QUEUE_NAMES,
  escapeCsvCell,
  importRowSchema,
  slugify,
  uniqueSlug,
  unescapeCsvCell,
} from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { StorageService } from '../common/storage.service';
import { QueueService } from '../common/queue.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AuditService } from '../audit/audit.service';

export interface ImportRowResult {
  row: number;
  sku: string;
  action: 'create' | 'update' | 'unchanged' | 'error';
  message?: string;
  changes?: Record<string, { from: unknown; to: unknown }>;
}

interface DiffedRow {
  result: ImportRowResult;
  /** Present for every row that is not an error. */
  parsed?: ImportRow;
}

const REQUIRED_COLUMNS = ['sku', 'title', 'price_minor'] as const;

type ExistingVariant = Awaited<ReturnType<ImportService['loadExisting']>>[number];

/**
 * CSV product import.
 *
 * Always two phases: analyze produces a per-row dry-run report and writes
 * nothing; apply commits it. The operator sees exactly what will change before
 * anything does — the same discipline M4's supplier sync will need, for the
 * same reason (a malformed file must never quietly rewrite the catalog).
 *
 * Rows are validated with `importRowSchema` (packages/shared), and every row
 * the apply writes gets its own transaction, audit entry and domain events,
 * exactly as if it had been made through the API.
 */
@Injectable()
export class ImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly storage: StorageService,
    private readonly queue: QueueService,
    private readonly audit: AuditService,
    private readonly events: DomainEventsService,
  ) {}

  /** Stores the upload and queues analysis; returns immediately. */
  async startImport(actor: Actor, file: { originalname: string; buffer: Buffer }) {
    this.authz.require(actor, 'product:write');
    if (file.buffer.length === 0) throw new BadRequestException('File is empty');

    const key = `imports/${Date.now()}-${slugify(file.originalname) || 'import'}.csv`;
    await this.storage.put(key, file.buffer, 'text/csv');

    const run = await this.prisma.importRun.create({
      data: {
        filename: file.originalname.slice(0, 255),
        storageKey: key,
        status: 'ANALYZING',
        actorId: actor.type === 'SYSTEM' ? null : actor.id,
        actorEmail: actor.type === 'SYSTEM' ? `system:${actor.reason}` : actor.email,
      },
    });

    // 5,000 rows would time out a request, so parsing happens in the worker.
    await this.queue.enqueue(QUEUE_NAMES.imports, JOB_NAMES.analyzeImport, {
      importRunId: run.id,
    });

    return run;
  }

  /** Worker step: parse, diff against the catalog, store the report. */
  async analyze(importRunId: string) {
    const run = await this.prisma.importRun.findUnique({ where: { id: importRunId } });
    if (!run) throw new NotFoundException(`Import run ${importRunId} not found`);
    // FAILED is allowed so a retry after a transient storage error can finish;
    // analysis writes nothing to the catalog, so repeating it is harmless.
    if (run.status !== 'ANALYZING' && run.status !== 'FAILED') {
      throw new BadRequestException(`Cannot analyze an import in state ${run.status}`);
    }

    try {
      const rows = this.parseCsv(await this.storage.get(run.storageKey));
      const results = (await this.diffRows(rows)).map((d) => d.result);
      const counts = this.count(results);

      const updated = await this.prisma.importRun.update({
        where: { id: importRunId },
        data: {
          status: 'PREVIEW_READY',
          totalRows: results.length,
          ...counts,
          report: results as unknown as object,
        },
      });

      this.events.emit('import.analyzed', {
        importRunId,
        totalRows: results.length,
        errorCount: counts.errorCount,
      });
      return updated;
    } catch (err) {
      await this.markFailed(importRunId, String(err));
      throw err;
    }
  }

  /** Operator confirms the preview; this queues the write. */
  async requestApply(actor: Actor, importRunId: string) {
    this.authz.require(actor, 'product:write');

    const run = await this.prisma.importRun.findUnique({ where: { id: importRunId } });
    if (!run) throw new NotFoundException('Import run not found');

    // Compare-and-set: of two concurrent confirmations only one moves the run
    // out of PREVIEW_READY, so an import can never be queued to apply twice.
    const claimed = await this.prisma.importRun.updateMany({
      where: { id: importRunId, status: 'PREVIEW_READY' },
      data: { status: 'APPLYING' },
    });
    if (claimed.count === 0) {
      const current = await this.prisma.importRun.findUniqueOrThrow({ where: { id: importRunId } });
      throw new BadRequestException(`Cannot apply an import in state ${current.status}`);
    }

    // Only the requester's id travels; the worker reloads their current role.
    // One attempt: a failed apply is marked FAILED and the operator re-uploads,
    // rather than a half-understood retry running unattended.
    await this.queue.enqueue(
      QUEUE_NAMES.imports,
      JOB_NAMES.applyImport,
      { importRunId, actorId: actor.type === 'SYSTEM' ? null : actor.id },
      { attempts: 1 },
    );

    return this.prisma.importRun.findUniqueOrThrow({ where: { id: importRunId } });
  }

  /**
   * Worker step: apply the report. Error rows are skipped, not fatal — one bad
   * row in five thousand should not discard the other 4,999.
   */
  async apply(importRunId: string, actor: Actor) {
    const run = await this.prisma.importRun.findUnique({ where: { id: importRunId } });
    if (!run) throw new NotFoundException(`Import run ${importRunId} not found`);
    // Only a run that requestApply moved to APPLYING may be written. This is
    // what stops a duplicate or forged job from applying a run twice, or one
    // nobody confirmed.
    if (run.status !== 'APPLYING') {
      throw new BadRequestException(`Cannot apply an import in state ${run.status}`);
    }

    try {
      // The worker acts for whoever confirmed; their current role must still
      // allow the write. Inside the try so a refusal marks the run FAILED
      // instead of leaving it stuck in APPLYING.
      this.authz.require(actor, 'product:write');

      // Re-read and re-diff rather than trusting the stored report: the catalog
      // may have moved between preview and apply.
      const rows = this.parseCsv(await this.storage.get(run.storageKey));
      const diffed = await this.diffRows(rows);

      let createCount = 0;
      let updateCount = 0;

      for (const { result, parsed } of diffed) {
        if (!parsed) continue;
        if (result.action === 'create') {
          await this.createFromRow(actor, parsed, importRunId);
          createCount += 1;
        } else if (result.action === 'update') {
          await this.updateFromRow(actor, parsed, result, importRunId);
          updateCount += 1;
        }
      }

      const results = diffed.map((d) => d.result);
      const updated = await this.prisma.$transaction(async (tx) => {
        const saved = await tx.importRun.update({
          where: { id: importRunId },
          data: {
            status: 'APPLIED',
            createCount,
            updateCount,
            errorCount: this.count(results).errorCount,
            report: results as unknown as object,
            appliedAt: new Date(),
          },
        });
        await this.audit.record(
          {
            actor,
            action: 'import.applied',
            subjectType: 'import_run',
            subjectId: importRunId,
            after: { createCount, updateCount, filename: run.filename },
          },
          tx,
        );
        return saved;
      });
      this.events.emit('import.applied', { importRunId, createCount, updateCount });

      return updated;
    } catch (err) {
      await this.markFailed(importRunId, String(err));
      throw err;
    }
  }

  async markFailed(importRunId: string, note: string): Promise<void> {
    await this.prisma.importRun.updateMany({
      where: { id: importRunId, status: { not: 'APPLIED' } },
      data: { status: 'FAILED', failureNote: note.slice(0, 500) },
    });
  }

  async get(actor: Actor, importRunId: string) {
    this.authz.require(actor, 'product:read');
    const run = await this.prisma.importRun.findUnique({ where: { id: importRunId } });
    if (!run) throw new NotFoundException('Import run not found');
    return run;
  }

  async list(actor: Actor, take = 25) {
    this.authz.require(actor, 'product:read');
    return this.prisma.importRun.findMany({ orderBy: { createdAt: 'desc' }, take });
  }

  /** Full catalog export in the same column shape the importer accepts. */
  async exportCsv(actor: Actor): Promise<string> {
    this.authz.require(actor, 'product:read');

    const variants = await this.prisma.variant.findMany({
      orderBy: { sku: 'asc' },
      include: { product: { select: { title: true, slug: true, status: true } } },
    });

    // Text cells are escaped against formula injection; the importer reverses
    // it, so the export still round-trips.
    const text = (value: string | null) => escapeCsvCell(value ?? '');
    return stringify(
      variants.map((variant) => ({
        sku: text(variant.sku),
        title: text(variant.product.title),
        handle: text(variant.product.slug),
        status: variant.product.status,
        price_minor: variant.priceMinor,
        compare_at_minor: variant.compareAtMinor ?? '',
        cost_minor: variant.costMinor ?? '',
        barcode: text(variant.barcode),
        gtin: text(variant.gtin),
        mpn: text(variant.mpn),
        weight_grams: variant.weightGrams ?? '',
      })),
      { header: true },
    );
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  private parseCsv(buffer: Buffer): Array<Record<string, string>> {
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

    if (rows.length === 0) throw new BadRequestException('CSV contains no data rows');

    const header = Object.keys(rows[0]!);
    const missing = REQUIRED_COLUMNS.filter((column) => !header.includes(column));
    if (missing.length > 0) {
      throw new BadRequestException(`CSV is missing required column(s): ${missing.join(', ')}`);
    }
    return rows;
  }

  private loadExisting(skus: string[]) {
    return this.prisma.variant.findMany({
      where: { sku: { in: skus } },
      include: { product: { select: { id: true, title: true, slug: true } } },
    });
  }

  /** Classifies every row without writing anything. */
  private async diffRows(rows: Array<Record<string, string>>): Promise<DiffedRow[]> {
    const skus = rows.map((row) => (row.sku ?? '').trim()).filter(Boolean);
    const bySku = new Map((await this.loadExisting(skus)).map((v) => [v.sku, v]));

    const seen = new Set<string>();
    const diffed: DiffedRow[] = [];

    for (const [index, raw] of rows.entries()) {
      // +2: header is line 1, and spreadsheet rows are 1-based.
      const rowNumber = index + 2;
      const sku = (raw.sku ?? '').trim();

      const parsed = importRowSchema.safeParse(raw);
      if (!parsed.success) {
        const message = parsed.error.issues[0]?.message ?? 'Invalid row';
        diffed.push({ result: { row: rowNumber, sku, action: 'error', message } });
        continue;
      }
      if (seen.has(sku)) {
        diffed.push({
          result: {
            row: rowNumber,
            sku,
            action: 'error',
            message: `Duplicate sku "${sku}" earlier in the file`,
          },
        });
        continue;
      }
      seen.add(sku);

      const current = bySku.get(sku);
      if (!current) {
        diffed.push({ result: { row: rowNumber, sku, action: 'create' }, parsed: parsed.data });
        continue;
      }

      const changes = this.changesFor(current, parsed.data);
      diffed.push({
        result: {
          row: rowNumber,
          sku,
          action: Object.keys(changes).length > 0 ? 'update' : 'unchanged',
          changes,
        },
        parsed: parsed.data,
      });
    }

    return diffed;
  }

  /** Field-level diff. A blank optional cell means "leave as is", never "clear". */
  private changesFor(current: ExistingVariant, row: ImportRow) {
    const changes: Record<string, { from: unknown; to: unknown }> = {};
    const compare = (field: string, from: unknown, to: unknown) => {
      if (to !== undefined && from !== to) changes[field] = { from, to };
    };

    compare('priceMinor', current.priceMinor, row.price_minor);
    compare('title', current.product.title, row.title);
    compare('compareAtMinor', current.compareAtMinor, row.compare_at_minor);
    compare('costMinor', current.costMinor, row.cost_minor);
    compare('weightGrams', current.weightGrams, row.weight_grams);
    compare('barcode', current.barcode, row.barcode);
    compare('gtin', current.gtin, row.gtin);
    compare('mpn', current.mpn, row.mpn);
    return changes;
  }

  private count(results: ImportRowResult[]) {
    return {
      createCount: results.filter((r) => r.action === 'create').length,
      updateCount: results.filter((r) => r.action === 'update').length,
      errorCount: results.filter((r) => r.action === 'error').length,
    };
  }

  private async createFromRow(actor: Actor, row: ImportRow, importRunId: string): Promise<void> {
    const base = slugify(row.handle || row.title);
    const clashes = await this.prisma.product.findMany({
      where: { slug: { startsWith: base } },
      select: { slug: true },
    });
    const status = row.status ?? 'DRAFT';

    const product = await this.prisma.$transaction(async (tx) => {
      const created = await tx.product.create({
        data: {
          title: row.title,
          slug: uniqueSlug(
            base,
            clashes.map((c) => c.slug),
          ),
          status,
          publishedAt: status === 'ACTIVE' ? new Date() : null,
          variants: {
            create: {
              sku: row.sku,
              priceMinor: row.price_minor,
              compareAtMinor: row.compare_at_minor ?? null,
              costMinor: row.cost_minor ?? null,
              barcode: row.barcode ?? null,
              gtin: row.gtin ?? null,
              mpn: row.mpn ?? null,
              weightGrams: row.weight_grams ?? null,
              inventoryItem: { create: {} },
            },
          },
        },
      });
      await this.audit.record(
        {
          actor,
          action: 'product.created',
          subjectType: 'product',
          subjectId: created.id,
          after: { title: created.title, handle: created.slug, status, importRunId },
        },
        tx,
      );
      return created;
    });

    this.events.emit('product.created', {
      productId: product.id,
      handle: product.slug,
      variantCount: 1,
    });
  }

  private async updateFromRow(
    actor: Actor,
    row: ImportRow,
    result: ImportRowResult,
    importRunId: string,
  ): Promise<void> {
    const changes = result.changes ?? {};
    const variantFields = Object.keys(changes).filter((field) => field !== 'title');

    const { variant, productId, handle } = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.variant.update({
        where: { sku: row.sku },
        data: {
          priceMinor: row.price_minor,
          ...(row.compare_at_minor !== undefined ? { compareAtMinor: row.compare_at_minor } : {}),
          ...(row.cost_minor !== undefined ? { costMinor: row.cost_minor } : {}),
          ...(row.weight_grams !== undefined ? { weightGrams: row.weight_grams } : {}),
          ...(row.barcode !== undefined ? { barcode: row.barcode } : {}),
          ...(row.gtin !== undefined ? { gtin: row.gtin } : {}),
          ...(row.mpn !== undefined ? { mpn: row.mpn } : {}),
        },
        include: { product: { select: { id: true, slug: true } } },
      });

      if (variantFields.length > 0) {
        await this.audit.record(
          {
            actor,
            action: 'variant.updated',
            subjectType: 'variant',
            subjectId: updated.id,
            before: Object.fromEntries(variantFields.map((f) => [f, changes[f]!.from])),
            after: {
              ...Object.fromEntries(variantFields.map((f) => [f, changes[f]!.to])),
              importRunId,
            },
          },
          tx,
        );
      }

      if (changes.title) {
        await tx.product.update({ where: { id: updated.productId }, data: { title: row.title } });
        await this.audit.record(
          {
            actor,
            action: 'product.updated',
            subjectType: 'product',
            subjectId: updated.productId,
            before: { title: changes.title.from },
            after: { title: changes.title.to, importRunId },
          },
          tx,
        );
      }

      return { variant: updated, productId: updated.productId, handle: updated.product.slug };
    });

    // Same events an API edit would emit, so downstream consumers (the M9
    // feed above all) see an imported price change like any other.
    if (variantFields.length > 0) {
      this.events.emit('variant.updated', {
        variantId: variant.id,
        sku: variant.sku,
        changed: variantFields,
      });
    }
    if (changes.priceMinor) {
      this.events.emit('variant.price_changed', {
        variantId: variant.id,
        sku: variant.sku,
        beforeMinor: changes.priceMinor.from as number,
        afterMinor: variant.priceMinor,
        currency: variant.currency,
      });
    }
    if (changes.title) {
      this.events.emit('product.updated', { productId, handle, changed: ['title'] });
    }
  }
}
