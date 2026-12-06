import { Injectable } from '@nestjs/common';
import { JOB_NAMES, isJobName, parseJobPayload } from '@pgautohub/shared';
import { MediaService } from '../media/media.service';
import { ImportService } from '../catalog/import.service';
import { JobActorService } from '../common/job-actor.service';
import { AvailabilityService } from '../inventory/availability.service';
import { SupplierSyncService } from '../inventory/supplier-sync.service';
import { CheckoutService } from '../checkout/checkout.service';
import { PaymentsService } from '../payments/payments.service';
import { EmailService } from '../email/email.service';
import { GmcFeedService } from '../feeds/gmc-feed.service';

/**
 * Routes a queued job to the service that does the work.
 *
 * Kept apart from the BullMQ wiring in `src/worker.ts` so the payload
 * validation and actor resolution can be tested without a running worker.
 * Every payload is parsed with its zod schema before anything acts on it.
 */
@Injectable()
export class JobDispatcherService {
  constructor(
    private readonly media: MediaService,
    private readonly imports: ImportService,
    private readonly jobActors: JobActorService,
    private readonly availability: AvailabilityService,
    private readonly supplierSync: SupplierSyncService,
    private readonly checkouts: CheckoutService,
    private readonly payments: PaymentsService,
    private readonly email: EmailService,
    private readonly feeds: GmcFeedService,
  ) {}

  async dispatch(jobName: string, data: unknown): Promise<unknown> {
    if (!isJobName(jobName)) throw new Error(`Unknown job: ${jobName}`);

    switch (jobName) {
      case JOB_NAMES.generateDerivatives: {
        const { mediaAssetId } = parseJobPayload(jobName, data);
        return { derivatives: await this.media.generateDerivatives(mediaAssetId) };
      }
      case JOB_NAMES.cleanupOrphans: {
        const { olderThanHours, dryRun } = parseJobPayload(jobName, data);
        return this.media.cleanupOrphans(olderThanHours, dryRun);
      }
      case JOB_NAMES.analyzeImport: {
        const { importRunId } = parseJobPayload(jobName, data);
        const run = await this.imports.analyze(importRunId);
        return { totalRows: run.totalRows, errorCount: run.errorCount };
      }
      case JOB_NAMES.applyImport: {
        const { importRunId, actorId } = parseJobPayload(jobName, data);
        // The requesting admin's *current* role decides; the service re-checks
        // product:write. If they were deactivated since, the run fails.
        let actor;
        try {
          actor = await this.jobActors.resolve(actorId, 'import-worker');
        } catch (err) {
          await this.imports.markFailed(importRunId, String(err));
          throw err;
        }
        const run = await this.imports.apply(importRunId, actor);
        return { createCount: run.createCount, updateCount: run.updateCount };
      }
      case JOB_NAMES.refreshAvailability: {
        const scope = parseJobPayload(jobName, data);
        return this.availability.refresh(scope);
      }
      case JOB_NAMES.analyzeSupplierSync: {
        const { syncRunId } = parseJobPayload(jobName, data);
        const run = await this.supplierSync.analyze(syncRunId);
        return { status: run.status, changedCount: run.changedCount, errorCount: run.errorCount };
      }
      case JOB_NAMES.applySupplierSync: {
        const { syncRunId, actorId } = parseJobPayload(jobName, data);
        // As import apply: the requester's current role decides, and the
        // service re-checks supplier:sync.
        let actor;
        try {
          actor = await this.jobActors.resolve(actorId, 'supplier-sync-worker');
        } catch (err) {
          await this.supplierSync.markFailed(syncRunId, String(err));
          throw err;
        }
        const run = await this.supplierSync.apply(syncRunId, actor);
        return { status: run.status, changedCount: run.changedCount };
      }
      case JOB_NAMES.rollbackSupplierSync: {
        const { syncRunId, actorId } = parseJobPayload(jobName, data);
        let actor;
        try {
          actor = await this.jobActors.resolve(actorId, 'supplier-sync-worker');
        } catch (err) {
          await this.supplierSync.abandonRollback(syncRunId, String(err));
          throw err;
        }
        const run = await this.supplierSync.rollback(syncRunId, actor);
        return { status: run.status };
      }
      case JOB_NAMES.releaseExpiredReservations: {
        parseJobPayload(jobName, data);
        return this.checkouts.expireReservations();
      }
      case JOB_NAMES.reconcilePayments: {
        parseJobPayload(jobName, data);
        return this.payments.reconcile();
      }
      case JOB_NAMES.sendEmails: {
        parseJobPayload(jobName, data);
        return this.email.sendDue();
      }
      case JOB_NAMES.generateGmcFeed: {
        const { trigger, actorId } = parseJobPayload(jobName, data);
        // A manual run acts as whoever asked, reloaded now (a deactivated
        // admin's request is refused); the service re-checks feed:publish.
        const actor = await this.jobActors.resolve(actorId, 'gmc-feed-worker');
        const run = await this.feeds.generate(trigger, actor);
        return { status: run.status, itemCount: run.itemCount };
      }
    }
  }
}
