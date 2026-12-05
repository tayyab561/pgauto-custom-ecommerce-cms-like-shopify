import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';
import { type Actor, JOB_NAMES, QUEUE_NAMES, slugify, uniqueSlug } from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { StorageService } from '../common/storage.service';
import { QueueService } from '../common/queue.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AuditService } from '../audit/audit.service';

export interface ImportRowResult {
  row: number;
  sku: string;
  action: 'create' | 'update' | 'error';
  message?: string;
  changes?: Record<string, { from: unknown; to: unknown }>;
}

const REQUIRED_COLUMNS = ['sku', 'title', 'price_minor'] as const;

/**
 * CSV product import.
 *
 * Always two phases: analyze produces a per-row dry-run report and writes
 * nothing; apply commits it. The operator sees exactly what will change before
 * anything does — the same discipline M4's supplier sync will need, for the
 * same reason (a malformed file must never quietly rewrite the catalog).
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

    try {
      const rows = this.parseCsv(await this.storage.get(run.storageKey));
      const results = await this.diffRows(rows);

      const createCount = results.filter((r) => r.action === 'create').length;
      const updateCount = results.filter((r) => r.action === 'update').length;
      const errorCount = results.filter((r) => r.action === 'error').length;

      const updated = await this.prisma.importRun.update({
        where: { id: importRunId },
        data: {
          status: 'PREVIEW_READY',
          totalRows: results.length,
          createCount,
          updateCount,
          errorCount,
          report: results as unknown as object,
        },
      });

      this.events.emit('import.analyzed', {
        importRunId,
        totalRows: results.length,
        errorCount,
      });
      return updated;
    } catch (err) {
      await this.prisma.importRun.update({
        where: { id: importRunId },
        data: { status: 'FAILED', failureNote: String(err).slice(0, 500) },
      });
      throw err;
    }
  }

  /** Operator confirms the preview; this queues the write. */
  async requestApply(actor: Actor, importRunId: string) {
    this.authz.require(actor, 'product:write');

    const run = await this.prisma.importRun.findUnique({ where: { id: importRunId } });
    if (!run) throw new NotFoundException('Import run not found');
    if (run.status !== 'PREVIEW_READY') {
      throw new BadRequestException(`Cannot apply an import in state ${run.status}`);
    }

    const updated = await this.prisma.importRun.update({
      where: { id: importRunId },
      data: { status: 'APPLYING' },
    });

    await this.queue.enqueue(QUEUE_NAMES.imports, JOB_NAMES.applyImport, {
      importRunId,
      actorId: actor.type === 'SYSTEM' ? null : actor.id,
      actorEmail: actor.type === 'SYSTEM' ? `system:${actor.reason}` : actor.email,
    });

    return updated;
  }

  /**
   * Worker step: apply the report. Error rows are skipped, not fatal — one bad
   * row in five thousand should not discard the other 4,999.
   */
  async apply(importRunId: string, actor: Actor) {
    const run = await this.prisma.importRun.findUnique({ where: { id: importRunId } });
    if (!run) throw new NotFoundException(`Import run ${importRunId} not found`);

    try {
      // Re-read and re-diff rather than trusting the stored report: the catalog
      // may have moved between preview and apply.
      const rows = this.parseCsv(await this.storage.get(run.storageKey));
      const results = await this.diffRows(rows);

      let createCount = 0;
      let updateCount = 0;

      for (const [index, result] of results.entries()) {
        if (result.action === 'error') continue;
        const row = rows[index]!;

        if (result.action === 'create') {
          await this.createFromRow(row);
          createCount += 1;
        } else {
          await this.updateFromRow(row);
          updateCount += 1;
        }
      }

      const updated = await this.prisma.importRun.update({
        where: { id: importRunId },
        data: {
          status: 'APPLIED',
          createCount,
          updateCount,
          errorCount: results.filter((r) => r.action === 'error').length,
          report: results as unknown as object,
          appliedAt: new Date(),
        },
      });

      await this.audit.record({
        actor,
        action: 'import.applied',
        subjectType: 'import_run',
        subjectId: importRunId,
        after: { createCount, updateCount, filename: run.filename },
      });
      this.events.emit('import.applied', { importRunId, createCount, updateCount });

      return updated;
    } catch (err) {
      await this.prisma.importRun.update({
        where: { id: importRunId },
        data: { status: 'FAILED', failureNote: String(err).slice(0, 500) },
      });
      throw err;
    }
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

    return stringify(
      variants.map((variant) => ({
        sku: variant.sku,
        title: variant.product.title,
        handle: variant.product.slug,
        status: variant.product.status,
        price_minor: variant.priceMinor,
        compare_at_minor: variant.compareAtMinor ?? '',
        cost_minor: variant.costMinor ?? '',
        barcode: variant.barcode ?? '',
        gtin: variant.gtin ?? '',
        mpn: variant.mpn ?? '',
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

  /** Classifies every row without writing anything. */
  private async diffRows(rows: Array<Record<string, string>>): Promise<ImportRowResult[]> {
    const skus = rows.map((row) => (row.sku ?? '').trim()).filter(Boolean);
    const existing = await this.prisma.variant.findMany({
      where: { sku: { in: skus } },
      include: { product: { select: { title: true } } },
    });
    const bySku = new Map(existing.map((variant) => [variant.sku, variant]));

    const seen = new Set<string>();
    const results: ImportRowResult[] = [];

    for (const [index, row] of rows.entries()) {
      // +2: header is line 1, and spreadsheet rows are 1-based.
      const rowNumber = index + 2;
      const sku = (row.sku ?? '').trim();

      const failure = this.validateRow(row, sku, seen);
      if (failure) {
        results.push({ row: rowNumber, sku, action: 'error', message: failure });
        continue;
      }
      seen.add(sku);

      const priceMinor = Number(row.price_minor);
      const current = bySku.get(sku);

      if (!current) {
        results.push({ row: rowNumber, sku, action: 'create' });
        continue;
      }

      const changes: Record<string, { from: unknown; to: unknown }> = {};
      if (current.priceMinor !== priceMinor) {
        changes.priceMinor = { from: current.priceMinor, to: priceMinor };
      }
      const title = (row.title ?? '').trim();
      if (title && current.product.title !== title) {
        changes.title = { from: current.product.title, to: title };
      }
      for (const [column, field] of [
        ['compare_at_minor', 'compareAtMinor'],
        ['cost_minor', 'costMinor'],
      ] as const) {
        if (row[column] === undefined || row[column] === '') continue;
        const next = Number(row[column]);
        if (Number.isInteger(next) && current[field] !== next) {
          changes[field] = { from: current[field], to: next };
        }
      }

      results.push({ row: rowNumber, sku, action: 'update', changes });
    }

    return results;
  }

  private validateRow(row: Record<string, string>, sku: string, seen: Set<string>): string | null {
    if (!sku) return 'Missing sku';
    if (seen.has(sku)) return `Duplicate sku "${sku}" earlier in the file`;
    if (!(row.title ?? '').trim()) return 'Missing title';

    const raw = (row.price_minor ?? '').trim();
    if (!raw) return 'Missing price_minor';
    const price = Number(raw);
    if (!Number.isFinite(price)) return `price_minor "${raw}" is not a number`;
    // Money is integer minor units; "19.99" here means someone exported dollars.
    if (!Number.isInteger(price)) {
      return `price_minor "${raw}" must be whole minor units (cents), not a decimal`;
    }
    if (price < 0) return 'price_minor must not be negative';

    return null;
  }

  private async createFromRow(row: Record<string, string>): Promise<void> {
    const title = row.title!.trim();
    const base = slugify(row.handle?.trim() || title);
    const clashes = await this.prisma.product.findMany({
      where: { slug: { startsWith: base } },
      select: { slug: true },
    });

    await this.prisma.product.create({
      data: {
        title,
        slug: uniqueSlug(
          base,
          clashes.map((c) => c.slug),
        ),
        status: this.parseStatus(row.status),
        variants: {
          create: {
            sku: row.sku!.trim(),
            priceMinor: Number(row.price_minor),
            compareAtMinor: this.optionalInt(row.compare_at_minor),
            costMinor: this.optionalInt(row.cost_minor),
            barcode: row.barcode?.trim() || null,
            gtin: row.gtin?.trim() || null,
            mpn: row.mpn?.trim() || null,
            weightGrams: this.optionalInt(row.weight_grams),
            inventoryItem: { create: {} },
          },
        },
      },
    });
  }

  private async updateFromRow(row: Record<string, string>): Promise<void> {
    const sku = row.sku!.trim();
    await this.prisma.variant.update({
      where: { sku },
      data: {
        priceMinor: Number(row.price_minor),
        ...(row.compare_at_minor ? { compareAtMinor: this.optionalInt(row.compare_at_minor) } : {}),
        ...(row.cost_minor ? { costMinor: this.optionalInt(row.cost_minor) } : {}),
        ...(row.barcode ? { barcode: row.barcode.trim() } : {}),
        ...(row.gtin ? { gtin: row.gtin.trim() } : {}),
        ...(row.mpn ? { mpn: row.mpn.trim() } : {}),
      },
    });

    const title = (row.title ?? '').trim();
    if (title) {
      const variant = await this.prisma.variant.findUnique({
        where: { sku },
        select: { productId: true },
      });
      if (variant) {
        await this.prisma.product.update({ where: { id: variant.productId }, data: { title } });
      }
    }
  }

  private parseStatus(value: string | undefined): 'DRAFT' | 'ACTIVE' | 'ARCHIVED' {
    const normalized = (value ?? '').trim().toUpperCase();
    return normalized === 'ACTIVE' || normalized === 'ARCHIVED' ? normalized : 'DRAFT';
  }

  private optionalInt(value: string | undefined): number | null {
    if (value === undefined || value.trim() === '') return null;
    const parsed = Number(value);
    return Number.isInteger(parsed) ? parsed : null;
  }
}
