import { Injectable } from '@nestjs/common';
import { JOB_NAMES, isJobName, parseJobPayload } from '@pgautohub/shared';
import { MediaService } from '../media/media.service';
import { ImportService } from '../catalog/import.service';
import { JobActorService } from '../common/job-actor.service';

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
    }
  }
}
