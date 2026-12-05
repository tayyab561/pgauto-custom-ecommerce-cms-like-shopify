/**
 * Queue names and job payload contracts (BullMQ).
 *
 * Long-running work never runs in the request cycle (CLAUDE.md). Payloads are
 * ids and primitives only — never whole records — so a job stays valid if the
 * row changes between enqueue and execution.
 */

export const QUEUE_NAMES = {
  media: 'media',
  imports: 'imports',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

export const JOB_NAMES = {
  generateDerivatives: 'media.generate-derivatives',
  cleanupOrphans: 'media.cleanup-orphans',
  analyzeImport: 'imports.analyze',
  applyImport: 'imports.apply',
} as const;

export interface GenerateDerivativesJob {
  mediaAssetId: string;
}

export interface CleanupOrphansJob {
  /** Assets unused for longer than this are removed. */
  olderThanHours: number;
  dryRun: boolean;
}

export interface AnalyzeImportJob {
  importRunId: string;
}

export interface ApplyImportJob {
  importRunId: string;
  actorId: string | null;
  actorEmail: string | null;
}

export interface JobPayloadMap {
  [JOB_NAMES.generateDerivatives]: GenerateDerivativesJob;
  [JOB_NAMES.cleanupOrphans]: CleanupOrphansJob;
  [JOB_NAMES.analyzeImport]: AnalyzeImportJob;
  [JOB_NAMES.applyImport]: ApplyImportJob;
}

/** Responsive widths generated for every image (ADR-free: see docs/modules/media.md). */
export const DERIVATIVE_WIDTHS = [320, 640, 1024, 1600, 2048] as const;
export const DERIVATIVE_FORMATS = ['webp', 'avif'] as const;
export type DerivativeFormat = (typeof DERIVATIVE_FORMATS)[number];
