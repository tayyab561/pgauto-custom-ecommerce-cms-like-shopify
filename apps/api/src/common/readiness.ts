/**
 * Dependency checks behind the readiness endpoints of the API
 * (`GET /api/v1/health/ready`) and the worker (its health server).
 *
 * Each check has a short timeout: a probe that hangs on a dead database is
 * worse than one that says "down". Results are words, never error text, so a
 * public probe leaks no hostnames or driver messages.
 */
export type CheckResult = 'ok' | 'down';

export interface DependencyProbes {
  database: () => Promise<unknown>;
  redis: () => Promise<unknown>;
}

export async function runCheck(
  probe: () => Promise<unknown>,
  timeoutMs = 2000,
): Promise<CheckResult> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), timeoutMs);
  });
  try {
    await Promise.race([probe(), timeout]);
    return 'ok';
  } catch {
    return 'down';
  } finally {
    clearTimeout(timer);
  }
}

export async function checkDependencies(
  probes: DependencyProbes,
  timeoutMs = 2000,
): Promise<Record<keyof DependencyProbes, CheckResult>> {
  const [database, redis] = await Promise.all([
    runCheck(probes.database, timeoutMs),
    runCheck(probes.redis, timeoutMs),
  ]);
  return { database, redis };
}
