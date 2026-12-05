import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  InvalidJobPayloadError,
  JOB_NAMES,
  QUEUE_NAMES,
  type Actor,
  type AdminActor,
  type AdminRole,
} from '@pgautohub/shared';
import {
  createAdmin,
  createHarness,
  createSeededVariant,
  resetTestRedis,
  type Harness,
  RUN_TOKEN,
} from '../../test/harness';
import { ImportService } from '../catalog/import.service';
import { QueueService } from '../common/queue.service';
import { JobDispatcherService } from './job-dispatcher.service';

/**
 * Hardening pass 1: the worker is a privileged caller, so what it trusts
 * matters. Before this pass the import-apply job ran as OWNER whoever asked,
 * and payloads were cast rather than validated.
 */

let h: Harness;
let imports: ImportService;
let dispatcher: JobDispatcherService;
let unique = 0;

function csv(lines: string[]): { originalname: string; buffer: Buffer } {
  return { originalname: 'catalog.csv', buffer: Buffer.from(lines.join('\n'), 'utf8') };
}

function asActor(admin: { id: string; email: string; role: AdminRole }): AdminActor {
  return { type: 'ADMIN', id: admin.id, email: admin.email, role: admin.role };
}

/** A run that is confirmed (APPLYING) and would change one variant's price. */
async function confirmedRun(requester: Actor, newPrice: number) {
  unique += 1;
  const variant = await createSeededVariant(h.prisma, 1000);
  const run = await imports.startImport(
    requester,
    csv(['sku,title,price_minor', `${variant.sku},Title ${Date.now()}-${unique},${newPrice}`]),
  );
  await imports.analyze(run.id);
  await imports.requestApply(requester, run.id);
  return { run, variant };
}

beforeAll(async () => {
  h = await createHarness();
  await resetTestRedis(h.redis);
  imports = h.app.get(ImportService);
  dispatcher = h.app.get(JobDispatcherService);
});

afterAll(async () => {
  await h.close();
});

describe('apply-import job authority', () => {
  it('acts with the requester’s current role, not OWNER', async () => {
    const staff = await createAdmin(h.prisma, 'STAFF');
    const { run, variant } = await confirmedRun(asActor(staff), 4321);

    // Demoted to a role without product:write after confirming.
    await h.prisma.adminUser.update({ where: { id: staff.id }, data: { role: 'FULFILLMENT' } });

    await expect(
      dispatcher.dispatch(JOB_NAMES.applyImport, { importRunId: run.id, actorId: staff.id }),
    ).rejects.toThrow(/product:write/);

    const after = await h.prisma.variant.findUniqueOrThrow({ where: { id: variant.id } });
    expect(after.priceMinor).toBe(1000);
    const failed = await h.prisma.importRun.findUniqueOrThrow({ where: { id: run.id } });
    expect(failed.status).toBe('FAILED');
  });

  it('refuses to act for a requester deactivated since confirming', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');
    const { run, variant } = await confirmedRun(asActor(admin), 5555);
    await h.prisma.adminUser.update({ where: { id: admin.id }, data: { isActive: false } });

    await expect(
      dispatcher.dispatch(JOB_NAMES.applyImport, { importRunId: run.id, actorId: admin.id }),
    ).rejects.toThrow(/deactivated/);

    expect(
      (await h.prisma.variant.findUniqueOrThrow({ where: { id: variant.id } })).priceMinor,
    ).toBe(1000);
    expect((await h.prisma.importRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe(
      'FAILED',
    );
  });

  it('audits the apply under the real requester', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');
    const { run, variant } = await confirmedRun(asActor(admin), 7777);

    await dispatcher.dispatch(JOB_NAMES.applyImport, { importRunId: run.id, actorId: admin.id });

    expect(
      (await h.prisma.variant.findUniqueOrThrow({ where: { id: variant.id } })).priceMinor,
    ).toBe(7777);
    const audit = await h.prisma.auditLog.findFirstOrThrow({
      where: { subjectType: 'import_run', subjectId: run.id, action: 'import.applied' },
    });
    expect(audit.actorId).toBe(admin.id);
    expect(audit.actorEmail).toBe(admin.email);
  });

  it('refuses a payload carrying extra authority fields', async () => {
    const owner = await createAdmin(h.prisma, 'OWNER');
    const { run, variant } = await confirmedRun(asActor(owner), 9999);

    await expect(
      dispatcher.dispatch(JOB_NAMES.applyImport, {
        importRunId: run.id,
        actorId: null,
        actorEmail: 'attacker@example.com',
        role: 'OWNER',
      }),
    ).rejects.toThrow(InvalidJobPayloadError);
    expect(
      (await h.prisma.variant.findUniqueOrThrow({ where: { id: variant.id } })).priceMinor,
    ).toBe(1000);
  });

  it('refuses an unknown job name', async () => {
    await expect(dispatcher.dispatch('imports.drop-everything', {})).rejects.toThrow(/Unknown job/);
  });
});

describe('apply happens once, and only after confirmation', () => {
  it('will not apply a run nobody confirmed', async () => {
    const owner = await createAdmin(h.prisma, 'OWNER');
    const variant = await createSeededVariant(h.prisma, 1000);
    const run = await imports.startImport(
      asActor(owner),
      csv(['sku,title,price_minor', `${variant.sku},Unconfirmed,2222`]),
    );
    await imports.analyze(run.id); // PREVIEW_READY, never confirmed

    await expect(
      dispatcher.dispatch(JOB_NAMES.applyImport, { importRunId: run.id, actorId: owner.id }),
    ).rejects.toThrow(/PREVIEW_READY/);
    expect(
      (await h.prisma.variant.findUniqueOrThrow({ where: { id: variant.id } })).priceMinor,
    ).toBe(1000);
    // A forged job must not knock the run out of its reviewable state.
    expect((await h.prisma.importRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe(
      'PREVIEW_READY',
    );
  });

  it('lets only one of two concurrent confirmations through', async () => {
    const owner = await createAdmin(h.prisma, 'OWNER');
    const actor = asActor(owner);
    const variant = await createSeededVariant(h.prisma, 1000);
    const run = await imports.startImport(
      actor,
      csv(['sku,title,price_minor', `${variant.sku},Race,3333`]),
    );
    await imports.analyze(run.id);

    const results = await Promise.allSettled([
      imports.requestApply(actor, run.id),
      imports.requestApply(actor, run.id),
      imports.requestApply(actor, run.id),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('will not apply the same run twice', async () => {
    const owner = await createAdmin(h.prisma, 'OWNER');
    const { run } = await confirmedRun(asActor(owner), 6000);
    await dispatcher.dispatch(JOB_NAMES.applyImport, { importRunId: run.id, actorId: owner.id });

    await expect(
      dispatcher.dispatch(JOB_NAMES.applyImport, { importRunId: run.id, actorId: owner.id }),
    ).rejects.toThrow(/APPLIED/);
    expect((await h.prisma.importRun.findUniqueOrThrow({ where: { id: run.id } })).status).toBe(
      'APPLIED',
    );
  });
});

describe('scheduled work', () => {
  it('keeps exactly one orphan-cleanup schedule however often the worker starts', async () => {
    const queues = h.app.get(QueueService);
    const id = `test-orphan-cleanup-${RUN_TOKEN}`;
    for (let i = 0; i < 3; i++) {
      await queues.schedule(
        QUEUE_NAMES.media,
        id,
        { pattern: '30 3 * * *' },
        JOB_NAMES.cleanupOrphans,
        {
          olderThanHours: 720,
          dryRun: true,
        },
      );
    }
    const queue = queues.queue(QUEUE_NAMES.media);
    const schedulers = (await queue.getJobSchedulers()).filter((s) => s.key === id || s.id === id);
    expect(schedulers).toHaveLength(1);
    await queue.removeJobScheduler(id);
  });

  it('refuses to schedule an invalid payload', async () => {
    const queues = h.app.get(QueueService);
    await expect(
      queues.schedule(
        QUEUE_NAMES.media,
        `bad-${RUN_TOKEN}`,
        { pattern: '* * * * *' },
        JOB_NAMES.cleanupOrphans,
        {
          olderThanHours: 1,
          dryRun: false,
        },
      ),
    ).rejects.toThrow(InvalidJobPayloadError);
  });
});
