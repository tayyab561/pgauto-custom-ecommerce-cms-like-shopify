import { describe, expect, it } from 'vitest';
import { assertProductionConfig, productionConfigProblems } from './production-config';

const good = {
  NODE_ENV: 'production',
  STORE_ID: 'pgautohub',
  DATABASE_URL: 'postgresql://u:p@postgres:5432/store',
  REDIS_URL: 'redis://redis:6379',
  S3_BUCKET: 'pgautohub-media',
  S3_ENDPOINT: 'https://s3.example.com',
  S3_ACCESS_KEY: 'key',
  S3_SECRET_KEY: 'secret',
  ORDER_LINK_SECRET: 'x'.repeat(40),
  STRIPE_SECRET_KEY: 'sk_live_abc',
  STRIPE_WEBHOOK_SECRET: 'whsec_abc',
  TAX_PROVIDER: 'stripe',
  RESEND_API_KEY: 're_abc',
  EMAIL_FROM: 'Shop <orders@example.com>',
  STOREFRONT_URL: 'https://shop.example.com',
  ADMIN_URL: 'https://admin.shop.example.com',
};

describe('production configuration check (pre-launch)', () => {
  it('accepts a complete store configuration', () => {
    expect(productionConfigProblems(good)).toEqual([]);
    expect(() => assertProductionConfig(good)).not.toThrow();
  });

  it('is not enforced outside production', () => {
    expect(() => assertProductionConfig({})).not.toThrow();
  });

  it('lists every problem at once, so one deploy attempt shows them all', () => {
    const problems = productionConfigProblems({ NODE_ENV: 'production' });
    const text = problems.join('\n');
    for (const key of [
      'STORE_ID',
      'DATABASE_URL',
      'REDIS_URL',
      'S3_BUCKET',
      'ORDER_LINK_SECRET',
      'STRIPE_SECRET_KEY',
      'STRIPE_WEBHOOK_SECRET',
      'TAX_PROVIDER',
      'RESEND_API_KEY',
      'EMAIL_FROM',
      'STOREFRONT_URL',
      'ADMIN_URL',
    ]) {
      expect(text).toContain(key);
    }
    expect(() => assertProductionConfig({ NODE_ENV: 'production' })).toThrow(/ORDER_LINK_SECRET/);
  });

  it.each([
    [{ STORE_ID: 'PG AutoHub' }, 'STORE_ID'],
    [{ ORDER_LINK_SECRET: 'short' }, 'ORDER_LINK_SECRET'],
    [{ STRIPE_SECRET_KEY: 'pk_live_abc' }, 'STRIPE_SECRET_KEY'],
    [{ TAX_PROVIDER: 'none' }, 'TAX_PROVIDER'],
    [{ STOREFRONT_URL: 'http://shop.example.com' }, 'STOREFRONT_URL'],
    [{ STOREFRONT_URL: 'https://shop.example.com/store' }, 'STOREFRONT_URL'],
    [{ LOG_LEVEL: 'debug' }, 'LOG_LEVEL'],
    [{ PRISMA_LOG_QUERIES: '1' }, 'PRISMA_LOG_QUERIES'],
  ])('refuses %o', (override, key) => {
    const problems = productionConfigProblems({ ...good, ...override });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain(key);
  });

  it('never echoes a secret value in a problem', () => {
    const text = productionConfigProblems({ ...good, ORDER_LINK_SECRET: 'tooshort-secret' }).join();
    expect(text).not.toContain('tooshort-secret');
  });
});
