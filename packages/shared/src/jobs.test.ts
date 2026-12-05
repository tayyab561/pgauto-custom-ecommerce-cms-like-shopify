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
