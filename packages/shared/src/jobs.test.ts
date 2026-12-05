import { describe, expect, it } from 'vitest';
import { InvalidJobPayloadError, JOB_NAMES, isJobName, parseJobPayload } from './jobs';

/**
 * Queue payloads are a trust boundary: anything that can write to Redis can
 * enqueue a job. These prove the contract is enforced, not just typed.
 */
describe('parseJobPayload', () => {
  it('accepts a well-formed payload', () => {
    expect(
      parseJobPayload(JOB_NAMES.applyImport, { importRunId: 'run_1', actorId: 'adm_1' }),
    ).toEqual({ importRunId: 'run_1', actorId: 'adm_1' });
    expect(parseJobPayload(JOB_NAMES.applyImport, { importRunId: 'run_1', actorId: null })).toEqual(
      {
        importRunId: 'run_1',
        actorId: null,
      },
    );
  });

  it('refuses a payload that tries to carry a role or email', () => {
    // The pre-hardening shape: the worker used to trust actorEmail and
    // hard-code OWNER. Extra keys are now an error, not silently ignored.
    expect(() =>
      parseJobPayload(JOB_NAMES.applyImport, {
        importRunId: 'run_1',
        actorId: 'adm_1',
        actorEmail: 'owner@example.com',
        role: 'OWNER',
      }),
    ).toThrow(InvalidJobPayloadError);
  });

  it('refuses missing or mistyped fields', () => {
    expect(() => parseJobPayload(JOB_NAMES.generateDerivatives, {})).toThrow(/mediaAssetId/);
    expect(() => parseJobPayload(JOB_NAMES.analyzeImport, { importRunId: 42 })).toThrow(
      InvalidJobPayloadError,
    );
    expect(() => parseJobPayload(JOB_NAMES.analyzeImport, null)).toThrow(InvalidJobPayloadError);
  });

  it('refuses an orphan cleanup that would delete fresh uploads', () => {
    expect(() =>
      parseJobPayload(JOB_NAMES.cleanupOrphans, { olderThanHours: 0, dryRun: false }),
    ).toThrow(/olderThanHours/);
    expect(() =>
      parseJobPayload(JOB_NAMES.cleanupOrphans, { olderThanHours: 1.5, dryRun: false }),
    ).toThrow(InvalidJobPayloadError);
    expect(
      parseJobPayload(JOB_NAMES.cleanupOrphans, { olderThanHours: 720, dryRun: true }),
    ).toEqual({
      olderThanHours: 720,
      dryRun: true,
    });
  });

  it('never echoes payload values in the error', () => {
    try {
      parseJobPayload(JOB_NAMES.applyImport, {
        importRunId: 'run_1',
        actorId: 'x',
        secret: 'hunter2',
      });
      expect.unreachable();
    } catch (err) {
      expect(String(err)).not.toContain('hunter2');
    }
  });

  it('knows its job names', () => {
    expect(isJobName(JOB_NAMES.applyImport)).toBe(true);
    expect(isJobName('imports.drop-tables')).toBe(false);
    expect(isJobName('toString')).toBe(false);
  });
});

describe('M4 job payloads', () => {
  it('accepts sync and availability payloads', () => {
    expect(parseJobPayload(JOB_NAMES.analyzeSupplierSync, { syncRunId: 'r1' })).toEqual({
      syncRunId: 'r1',
    });
    expect(parseJobPayload(JOB_NAMES.refreshAvailability, {})).toEqual({});
    expect(parseJobPayload(JOB_NAMES.refreshAvailability, { variantIds: ['v1'] })).toEqual({
      variantIds: ['v1'],
    });
  });

  it('refuses a sync apply or rollback payload that carries authority or flags', () => {
    expect(() =>
      parseJobPayload(JOB_NAMES.applySupplierSync, {
        syncRunId: 'r1',
        actorId: 'a1',
        role: 'OWNER',
      }),
    ).toThrow(InvalidJobPayloadError);
    // There is no way to ask the worker to skip the anomaly halt.
    expect(() =>
      parseJobPayload(JOB_NAMES.applySupplierSync, {
        syncRunId: 'r1',
        actorId: 'a1',
        skipAnomalyCheck: true,
      }),
    ).toThrow(InvalidJobPayloadError);
    expect(() => parseJobPayload(JOB_NAMES.rollbackSupplierSync, { syncRunId: 'r1' })).toThrow(
      /actorId/,
    );
  });

  it('caps refresh batches', () => {
    expect(() =>
      parseJobPayload(JOB_NAMES.refreshAvailability, {
        variantIds: Array.from({ length: 1001 }, (_, i) => `v${i}`),
      }),
    ).toThrow(InvalidJobPayloadError);
  });
});
