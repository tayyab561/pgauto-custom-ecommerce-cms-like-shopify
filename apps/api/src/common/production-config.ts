/**
 * Boot-time configuration check (pre-launch pass).
 *
 * Several settings were checked only when first used: a production store
 * missing ORDER_LINK_SECRET booted, took a payment, and failed when the
 * confirmation email was rendered; Resend and the GMC feed likewise. A
 * deployment of a new store (ADR 0004) is mostly environment, so a typo
 * there must stop the release, not the first customer.
 *
 * `productionConfigProblems` lists everything wrong at once; the API and the
 * worker refuse to start in production while the list is non-empty. Outside
 * production nothing is enforced (development runs with fakes).
 */

type Env = Record<string, string | undefined>;

/** Lowercase letters, digits and dashes; 2–32 characters. Used in markers and backups. */
export const STORE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{1,31}$/;

function present(env: Env, key: string): boolean {
  return (env[key] ?? '').trim().length > 0;
}

function httpsOrigin(value: string | undefined): boolean {
  if (!value) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (url.pathname === '/' || url.pathname === '');
  } catch {
    return false;
  }
}

export function productionConfigProblems(env: Env): string[] {
  const problems: string[] = [];
  const need = (key: string, why: string) => {
    if (!present(env, key)) problems.push(`${key} is required (${why})`);
  };

  if (!STORE_ID_PATTERN.test(env.STORE_ID ?? '')) {
    problems.push('STORE_ID must be 2–32 lowercase letters, digits or dashes (e.g. "pgautohub")');
  }
  need('DATABASE_URL', 'this store’s own Postgres database');
  need('REDIS_URL', 'this store’s own Redis; never shared with another store');
  need('S3_BUCKET', 'this store’s own bucket');
  need('S3_ENDPOINT', 'object storage');
  need('S3_ACCESS_KEY', 'object storage');
  need('S3_SECRET_KEY', 'object storage');

  if ((env.ORDER_LINK_SECRET ?? '').length < 32) {
    problems.push('ORDER_LINK_SECRET must be 32+ characters, distinct for every store');
  }
  if (!/^sk_(live|test)_/.test(env.STRIPE_SECRET_KEY ?? '')) {
    problems.push('STRIPE_SECRET_KEY must be a Stripe secret key (sk_live_…)');
  }
  if (!/^whsec_/.test(env.STRIPE_WEBHOOK_SECRET ?? '')) {
    problems.push('STRIPE_WEBHOOK_SECRET must be the webhook signing secret (whsec_…)');
  }
  if (env.TAX_PROVIDER !== 'stripe') {
    problems.push('TAX_PROVIDER must be "stripe" in production');
  }
  need('RESEND_API_KEY', 'transactional email');
  need('EMAIL_FROM', 'the sender on a domain verified in Resend');

  for (const key of ['STOREFRONT_URL', 'ADMIN_URL']) {
    if (!httpsOrigin(env[key])) problems.push(`${key} must be an https origin with no path`);
  }

  const level = env.LOG_LEVEL?.trim().toLowerCase();
  if (level === 'debug' || level === 'verbose') {
    problems.push('LOG_LEVEL debug/verbose logs event payloads; use "log" or higher in production');
  }
  if (env.PRISMA_LOG_QUERIES === '1') {
    problems.push('PRISMA_LOG_QUERIES=1 is for the test suite, not production');
  }
  return problems;
}

/** Throws with every problem listed when NODE_ENV=production. */
export function assertProductionConfig(env: Env = process.env): void {
  if (env.NODE_ENV !== 'production') return;
  const problems = productionConfigProblems(env);
  if (problems.length > 0) {
    throw new Error(`Refusing to start: configuration problems\n- ${problems.join('\n- ')}`);
  }
}
