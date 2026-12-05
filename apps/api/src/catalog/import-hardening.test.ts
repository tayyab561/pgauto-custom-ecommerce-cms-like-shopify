import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Actor, DomainEvent } from '@pgautohub/shared';
import {
  createAdmin,
  createHarness,
  createSeededVariant,
  http,
  loginAdmin,
  resetTestRedis,
  type Harness,
  RUN_TOKEN,
} from '../../test/harness';
import { ImportService } from './import.service';
import { DomainEventsService } from '../common/domain-events.service';

/**
 * Hardening pass 1 — CSV import. Rows are zod-validated, an import write is
 * audited and announced like any API write, unchanged rows are not touched,
 * the export is safe to open in a spreadsheet, and the upload route itself is
 * tested over HTTP (deferred from M3).
 */

let h: Harness;
let imports: ImportService;
let actor: Actor;
let n = 0;

function csv(lines: string[]): { originalname: string; buffer: Buffer } {
  return { originalname: 'catalog.csv', buffer: Buffer.from(lines.join('\n'), 'utf8') };
}

function uid(prefix: string): string {
  n += 1;
  return `${prefix}-${Date.now()}-${RUN_TOKEN}-${n}`;
}

async function applyCsv(lines: string[]) {
  const run = await imports.startImport(actor, csv(lines));
  await imports.analyze(run.id);
  await imports.requestApply(actor, run.id);
  return imports.apply(run.id, actor);
}

beforeAll(async () => {
  h = await createHarness();
  await resetTestRedis(h.redis);
  imports = h.app.get(ImportService);
  const owner = await createAdmin(h.prisma, 'OWNER');
  actor = { type: 'ADMIN', id: owner.id, email: owner.email, role: 'OWNER' };
});

afterAll(async () => {
  await h.close();
});

describe('row validation', () => {
  it('makes a decimal compare-at an error row instead of wiping the value', async () => {
    const variant = await createSeededVariant(h.prisma, 10000);
    await h.prisma.variant.update({ where: { id: variant.id }, data: { compareAtMinor: 15000 } });

    const applied = await applyCsv([
      'sku,title,price_minor,compare_at_minor',
      `${variant.sku},Same Title,10000,149.99`,
    ]);
    expect(applied.errorCount).toBe(1);

    const after = await h.prisma.variant.findUniqueOrThrow({ where: { id: variant.id } });
    expect(after.compareAtMinor).toBe(15000);
  });

  it('refuses an unknown status rather than quietly drafting the product', async () => {
    const run = await imports.startImport(
      actor,
      csv(['sku,title,price_minor,status', `${uid('STATUS')},Wheel,1000,published`]),
    );
    const analyzed = await imports.analyze(run.id);
    expect(analyzed.errorCount).toBe(1);
  });
});

describe('apply writes like the API does', () => {
  it('audits each changed variant and emits variant.price_changed', async () => {
    const variant = await createSeededVariant(h.prisma, 5000);
    const events = h.app.get(DomainEventsService);
    const seen: DomainEvent[] = [];
    const off = events.onAny((e) => seen.push(e));
    try {
      await applyCsv(['sku,title,price_minor', `${variant.sku},Retitled ${uid('T')},6500`]);
    } finally {
      off();
    }

    const priceEvent = seen.find(
      (e) =>
        e.name === 'variant.price_changed' && (e.payload as { sku: string }).sku === variant.sku,
    );
    expect(priceEvent?.payload).toMatchObject({ beforeMinor: 5000, afterMinor: 6500 });
    expect(seen.some((e) => e.name === 'product.updated')).toBe(true);

    const audit = await h.prisma.auditLog.findFirstOrThrow({
      where: { subjectType: 'variant', subjectId: variant.id, action: 'variant.updated' },
    });
    expect(audit.actorId).toBe(actor.type === 'ADMIN' ? actor.id : null);
    expect(audit.before).toMatchObject({ priceMinor: 5000 });
    expect(audit.after).toMatchObject({ priceMinor: 6500 });
  });

  it('leaves unchanged rows untouched', async () => {
    const variant = await createSeededVariant(h.prisma, 4200);
    const product = await h.prisma.product.findUniqueOrThrow({ where: { id: variant.productId } });
    const before = await h.prisma.variant.findUniqueOrThrow({ where: { id: variant.id } });

    const applied = await applyCsv([
      'sku,title,price_minor',
      `${variant.sku},${product.title},4200`,
    ]);
    expect(applied.updateCount).toBe(0);

    const after = await h.prisma.variant.findUniqueOrThrow({ where: { id: variant.id } });
    expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
    expect(
      await h.prisma.auditLog.count({ where: { subjectType: 'variant', subjectId: variant.id } }),
    ).toBe(0);
  });

  it('audits a created product', async () => {
    const sku = uid('CREATED');
    await applyCsv(['sku,title,price_minor', `${sku},New Import Wheel,9900`]);
    const variant = await h.prisma.variant.findUniqueOrThrow({ where: { sku } });
    expect(
      await h.prisma.auditLog.count({
        where: { subjectType: 'product', subjectId: variant.productId, action: 'product.created' },
      }),
    ).toBe(1);
  });
});

describe('export', () => {
  it('neutralises formula payloads and still round-trips them', async () => {
    const sku = uid('FORMULA');
    const title = '=HYPERLINK("http://evil.example","click")';
    await applyCsv(['sku,title,price_minor', `${sku},"${title.replaceAll('"', '""')}",1234`]);

    const out = await imports.exportCsv(actor);
    const line = out.split('\n').find((l) => l.startsWith(sku))!;
    expect(line).toContain(`'=HYPERLINK`);
    expect(line).not.toMatch(/,=HYPERLINK/);

    // Re-importing the export changes nothing.
    const header = out.split('\n')[0]!;
    const run = await imports.startImport(actor, csv([header, line]));
    const analyzed = await imports.analyze(run.id);
    expect(analyzed.errorCount).toBe(0);
    expect(analyzed.updateCount).toBe(0);
    const product = await h.prisma.variant.findUniqueOrThrow({
      where: { sku },
      include: { product: true },
    });
    expect(product.product.title).toBe(title);
  });
});

describe('upload route over HTTP', () => {
  it('queues analysis for a permitted admin', async () => {
    const owner = await createAdmin(h.prisma, 'OWNER');
    const cookie = await loginAdmin(h.app, owner.email);
    const res = await http(h.app)
      .post('/api/v1/imports')
      .set('Cookie', cookie)
      .attach(
        'file',
        Buffer.from(`sku,title,price_minor\n${uid('HTTP')},Via HTTP,100\n`),
        'upload.csv',
      )
      .expect(201);
    expect(res.body.status).toBe('ANALYZING');
    expect(res.body.actorId).toBe(owner.id);
  });

  it('refuses a role without product:write and stores nothing', async () => {
    const fulfillment = await createAdmin(h.prisma, 'FULFILLMENT');
    const cookie = await loginAdmin(h.app, fulfillment.email);
    const before = await h.prisma.importRun.count();
    await http(h.app)
      .post('/api/v1/imports')
      .set('Cookie', cookie)
      .attach('file', Buffer.from('sku,title,price_minor\nX,Y,1\n'), 'upload.csv')
      .expect(403);
    expect(await h.prisma.importRun.count()).toBe(before);
  });

  it('refuses a file over the size cap', async () => {
    const owner = await createAdmin(h.prisma, 'OWNER');
    const cookie = await loginAdmin(h.app, owner.email);
    await http(h.app)
      .post('/api/v1/imports')
      .set('Cookie', cookie)
      .attach('file', Buffer.alloc(20 * 1024 * 1024 + 1, 'a'), 'huge.csv')
      .expect(413);
  });

  it('refuses to apply over HTTP for a role without product:write', async () => {
    const fulfillment = await createAdmin(h.prisma, 'FULFILLMENT');
    const cookie = await loginAdmin(h.app, fulfillment.email);
    const run = await imports.startImport(
      actor,
      csv(['sku,title,price_minor', `${uid('NOAPPLY')},Y,1`]),
    );
    await imports.analyze(run.id);
    await http(h.app).post(`/api/v1/imports/${run.id}/apply`).set('Cookie', cookie).expect(403);
    expect((await h.prisma.importRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe(
      'PREVIEW_READY',
    );
  });
});
