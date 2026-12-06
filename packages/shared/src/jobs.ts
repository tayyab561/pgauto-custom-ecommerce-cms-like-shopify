import { z } from 'zod';

/**
 * Queue names and job payload contracts (BullMQ).
 *
 * Long-running work never runs in the request cycle (CLAUDE.md). Payloads are
 * ids and primitives only — never whole records — so a job stays valid if the
 * row changes between enqueue and execution.
 *
 * Every payload has a zod schema and the worker parses with it before acting
 * (CLAUDE.md: zod at every boundary, queue payloads included). Redis is a
 * boundary: anything that can write to it can enqueue a job.
 */

export const QUEUE_NAMES = {
  media: 'media',
  imports: 'imports',
  inventory: 'inventory',
  supplierSync: 'supplier-sync',
  payments: 'payments',
  email: 'email',
  feeds: 'feeds',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

export const JOB_NAMES = {
  generateDerivatives: 'media.generate-derivatives',
  cleanupOrphans: 'media.cleanup-orphans',
  analyzeImport: 'imports.analyze',
  applyImport: 'imports.apply',
  refreshAvailability: 'inventory.refresh-availability',
  analyzeSupplierSync: 'supplier-sync.analyze',
  applySupplierSync: 'supplier-sync.apply',
  rollbackSupplierSync: 'supplier-sync.rollback',
  releaseExpiredReservations: 'inventory.release-expired-reservations',
  reconcilePayments: 'payments.reconcile',
  sendEmails: 'email.send',
  generateGmcFeed: 'feeds.generate-gmc',
} as const;

const id = z.string().min(1).max(64);

export const generateDerivativesJobSchema = z.object({ mediaAssetId: id }).strict();
export type GenerateDerivativesJob = z.infer<typeof generateDerivativesJobSchema>;

export const cleanupOrphansJobSchema = z
  .object({
    /** Assets unused for longer than this are removed. At least a day. */
    olderThanHours: z
      .number()
      .int()
      .min(24)
      .max(24 * 365),
    dryRun: z.boolean(),
  })
  .strict();
export type CleanupOrphansJob = z.infer<typeof cleanupOrphansJobSchema>;

export const analyzeImportJobSchema = z.object({ importRunId: id }).strict();
export type AnalyzeImportJob = z.infer<typeof analyzeImportJobSchema>;

/**
 * Carries only *who* asked. The worker reloads that admin and uses their
 * current role and active flag — a payload never grants authority by itself.
 */
export const applyImportJobSchema = z
  .object({
    importRunId: id,
    /** Null when a SYSTEM actor requested the apply. */
    actorId: id.nullable(),
  })
  .strict();
export type ApplyImportJob = z.infer<typeof applyImportJobSchema>;

/**
 * Rebuilds materialized availability. With neither list it rebuilds every
 * variant (the 15-minute safety net); otherwise only the named variants and
 * the variants of the named products. Lists are capped so one job stays small.
 */
export const refreshAvailabilityJobSchema = z
  .object({
    variantIds: z.array(id).max(1000).optional(),
    productIds: z.array(id).max(1000).optional(),
  })
  .strict();
export type RefreshAvailabilityJob = z.infer<typeof refreshAvailabilityJobSchema>;

export const analyzeSupplierSyncJobSchema = z.object({ syncRunId: id }).strict();
export type AnalyzeSupplierSyncJob = z.infer<typeof analyzeSupplierSyncJobSchema>;

/** As applyImport: only *who* asked travels; the worker reloads their role. */
export const applySupplierSyncJobSchema = z
  .object({ syncRunId: id, actorId: id.nullable() })
  .strict();
export type ApplySupplierSyncJob = z.infer<typeof applySupplierSyncJobSchema>;

export const rollbackSupplierSyncJobSchema = z
  .object({ syncRunId: id, actorId: id.nullable() })
  .strict();
export type RollbackSupplierSyncJob = z.infer<typeof rollbackSupplierSyncJobSchema>;

/**
 * Releases checkout and unpaid-order reservations past their expiry (M5).
 * Runs every minute. Takes nothing: the database says what has expired, so a
 * forged job can at worst release what was due for release anyway.
 */
export const releaseExpiredReservationsJobSchema = z.object({}).strict();
export type ReleaseExpiredReservationsJob = z.infer<typeof releaseExpiredReservationsJobSchema>;

/**
 * Does the gateway calls that must never run inside a webhook transaction or
 * request (M6): pending refunds, cancelling the payment of an order the sweep
 * cancelled, and recording paid orders with the tax provider. Runs every
 * minute and right after a webhook that needs it. Takes nothing: the database
 * says what is due, and every call carries an idempotency key, so a forged or
 * repeated job can at worst do what was due anyway.
 */
export const reconcilePaymentsJobSchema = z.object({}).strict();
export type ReconcilePaymentsJob = z.infer<typeof reconcilePaymentsJobSchema>;

/**
 * Delivers due rows of the transactional email outbox (M7). Runs every
 * minute and right after a write that queued mail. Takes nothing: the
 * outbox says what is due, and each send carries the row's dedupe key as the
 * provider's idempotency key, so a forged or repeated job can at worst send
 * what was due anyway — once.
 */
export const sendEmailsJobSchema = z.object({}).strict();
export type SendEmailsJob = z.infer<typeof sendEmailsJobSchema>;

/**
 * Builds the Merchant Center feed from the availability snapshots, validates
 * it, diffs it against the published one and publishes it unless an anomaly
 * halts it (M9). Queued a minute after catalog/availability changes, hourly,
 * and on request. Carries only *why* and *who*: the worker reloads the
 * requester (null = the system), and the run itself decides everything from
 * the database — a forged job can at worst regenerate the feed.
 */
export const generateGmcFeedJobSchema = z
  .object({
    trigger: z.enum(['change', 'schedule', 'manual']),
    actorId: id.nullable(),
  })
  .strict();
export type GenerateGmcFeedJob = z.infer<typeof generateGmcFeedJobSchema>;

export interface JobPayloadMap {
  [JOB_NAMES.generateDerivatives]: GenerateDerivativesJob;
  [JOB_NAMES.cleanupOrphans]: CleanupOrphansJob;
  [JOB_NAMES.analyzeImport]: AnalyzeImportJob;
  [JOB_NAMES.applyImport]: ApplyImportJob;
  [JOB_NAMES.refreshAvailability]: RefreshAvailabilityJob;
  [JOB_NAMES.analyzeSupplierSync]: AnalyzeSupplierSyncJob;
  [JOB_NAMES.applySupplierSync]: ApplySupplierSyncJob;
  [JOB_NAMES.rollbackSupplierSync]: RollbackSupplierSyncJob;
  [JOB_NAMES.releaseExpiredReservations]: ReleaseExpiredReservationsJob;
  [JOB_NAMES.reconcilePayments]: ReconcilePaymentsJob;
  [JOB_NAMES.sendEmails]: SendEmailsJob;
  [JOB_NAMES.generateGmcFeed]: GenerateGmcFeedJob;
}

export type JobName = keyof JobPayloadMap;

export const JOB_SCHEMAS: { [K in JobName]: z.ZodType<JobPayloadMap[K]> } = {
  [JOB_NAMES.generateDerivatives]: generateDerivativesJobSchema,
  [JOB_NAMES.cleanupOrphans]: cleanupOrphansJobSchema,
  [JOB_NAMES.analyzeImport]: analyzeImportJobSchema,
  [JOB_NAMES.applyImport]: applyImportJobSchema,
  [JOB_NAMES.refreshAvailability]: refreshAvailabilityJobSchema,
  [JOB_NAMES.analyzeSupplierSync]: analyzeSupplierSyncJobSchema,
  [JOB_NAMES.applySupplierSync]: applySupplierSyncJobSchema,
  [JOB_NAMES.rollbackSupplierSync]: rollbackSupplierSyncJobSchema,
  [JOB_NAMES.releaseExpiredReservations]: releaseExpiredReservationsJobSchema,
  [JOB_NAMES.reconcilePayments]: reconcilePaymentsJobSchema,
  [JOB_NAMES.sendEmails]: sendEmailsJobSchema,
  [JOB_NAMES.generateGmcFeed]: generateGmcFeedJobSchema,
};

export class InvalidJobPayloadError extends Error {
  constructor(jobName: string, issues: string) {
    super(`Invalid payload for job ${jobName}: ${issues}`);
    this.name = 'InvalidJobPayloadError';
  }
}

/** Validates a job payload. Throws InvalidJobPayloadError, naming fields but not values. */
export function parseJobPayload<K extends JobName>(jobName: K, data: unknown): JobPayloadMap[K] {
  const result = JOB_SCHEMAS[jobName].safeParse(data);
  if (result.success) return result.data;
  const issues = result.error.issues
    .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
    .join('; ');
  throw new InvalidJobPayloadError(jobName, issues);
}

export function isJobName(name: string): name is JobName {
  return Object.prototype.hasOwnProperty.call(JOB_SCHEMAS, name);
}

/** Default age before an unattached media asset is cleaned up: 30 days. */
export const DEFAULT_ORPHAN_MEDIA_HOURS = 30 * 24;

/** Responsive widths generated for every image (ADR-free: see docs/modules/media.md). */
export const DERIVATIVE_WIDTHS = [320, 640, 1024, 1600, 2048] as const;
export const DERIVATIVE_FORMATS = ['webp', 'avif'] as const;
export type DerivativeFormat = (typeof DERIVATIVE_FORMATS)[number];
