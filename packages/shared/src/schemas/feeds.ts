import { z } from 'zod';
import type { FeedAnomaly, GmcIssue, GmcItemChange } from '../feed/gmc';

/** Boundary validation and stored shapes for the GMC feed routes (M9). */

export const FEED_RUN_STATUSES = ['PUBLISHED', 'HALTED', 'UNCHANGED', 'FAILED'] as const;
export type FeedRunStatus = (typeof FEED_RUN_STATUSES)[number];

export const listFeedRunsQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    perPage: z.coerce.number().int().min(1).max(100).default(25),
    status: z.enum(FEED_RUN_STATUSES).optional(),
  })
  .strict();
export type ListFeedRunsQuery = z.infer<typeof listFeedRunsQuerySchema>;

export const feedRunIdSchema = z.string().trim().min(1).max(64);

/** Lists in a stored report are capped; the counts on the run are exact. */
export const FEED_REPORT_SAMPLE = 200;

/** What a run keeps in `feed_runs.report`: enough to review a halt without the files. */
export interface FeedRunReport {
  issues: GmcIssue[];
  diff: {
    added: string[];
    removed: string[];
    changed: GmcItemChange[];
    wentOutOfStock: string[];
    priceSwings: Array<{ id: string; fromMinor: number; toMinor: number }>;
  };
  anomalies: FeedAnomaly[];
  /** The run this one was compared with (the feed being served at the time). */
  comparedWith: string | null;
}
