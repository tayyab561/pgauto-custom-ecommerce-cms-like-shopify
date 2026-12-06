import { describe, expect, it } from 'vitest';
import { AppLogger, logFormat, logLevels, redact, redactPath } from './logger';

describe('log levels (pre-launch)', () => {
  it('prints no debug in production unless asked, so event payloads stay out of the logs', () => {
    expect(logLevels({ NODE_ENV: 'production' })).toEqual(['fatal', 'error', 'warn', 'log']);
    expect(logLevels({ NODE_ENV: 'production', LOG_LEVEL: 'warn' })).toEqual([
      'fatal',
      'error',
      'warn',
    ]);
    expect(logLevels({})).toContain('debug');
    expect(logLevels({ NODE_ENV: 'production', LOG_LEVEL: 'nonsense' })).not.toContain('debug');
  });

  it('writes JSON in production and text in development', () => {
    expect(logFormat({ NODE_ENV: 'production' })).toBe('json');
    expect(logFormat({})).toBe('text');
    expect(logFormat({ NODE_ENV: 'production', LOG_FORMAT: 'text' })).toBe('text');
  });

  it('drops a domain-event debug line in production (it carried customer emails)', () => {
    const lines: string[] = [];
    const logger = new AppLogger({ NODE_ENV: 'production' }, (l) => lines.push(l));
    logger.debug('customer.registered {"email":"jane@example.com"}', 'DomainEventsService');
    logger.log('kept', 'X');
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ level: 'log', context: 'X', msg: 'kept' });
  });
});

describe('redaction', () => {
  it('removes order-status tokens from API and storefront paths', () => {
    expect(redact('GET /api/v1/order-status/ord_123/abcDEF_-9 200')).toBe(
      'GET /api/v1/order-status/ord_123/[redacted] 200',
    );
    expect(redactPath('/orders/status/ord_1/tok3n?x=1')).toBe('/orders/status/ord_1/[redacted]');
  });

  it('drops query strings from access-log paths', () => {
    expect(redactPath('/api/v1/storefront/products?q=jane%40example.com&page=2')).toBe(
      '/api/v1/storefront/products',
    );
  });

  it('removes keys, secrets, credentials and email local parts', () => {
    const line = [
      'sk_live_51Habc123',
      'rk_test_9xyz',
      'whsec_abcdef0123',
      're_AbCdEfGh12345678ijkl',
      'postgresql://pgautohub:s3cret@db:5432/pgautohub',
      'redis://:redispass@redis:6379',
      'Authorization: Bearer eyJhbGciOi.payload.sig',
      'Basic bWVyY2hhbnQ6cGFzcw==',
      'to jane.doe+x@example.com',
    ].join(' ');
    const out = redact(line);
    for (const secret of [
      '51Habc123',
      '9xyz',
      'abcdef0123',
      'AbCdEfGh12345678ijkl',
      's3cret',
      'redispass',
      'eyJhbGciOi',
      'bWVyY2hhbnQ6cGFzcw',
      'jane.doe',
    ]) {
      expect(out).not.toContain(secret);
    }
    expect(out).toContain('***@example.com');
    expect(out).toContain('@db:5432/pgautohub');
  });

  it('redacts whatever the caller passed, stack traces included', () => {
    const lines: string[] = [];
    const logger = new AppLogger({ NODE_ENV: 'production' }, (l) => lines.push(l));
    const err = new Error('Stripe said no for sk_live_abc123');
    logger.error('payment failed for bob@example.com', err.stack, 'Payments');
    const entry = JSON.parse(lines[0]!);
    expect(entry).toMatchObject({ level: 'error', context: 'Payments' });
    expect(lines[0]).not.toContain('sk_live_abc123');
    expect(lines[0]).not.toContain('bob@');
    expect(entry.detail).toContain('Error: Stripe said no');
  });

  it('redacts string fields of structured events', () => {
    const lines: string[] = [];
    const logger = new AppLogger({ LOG_FORMAT: 'json' }, (l) => lines.push(l));
    logger.event('log', 'Access', 'GET', { path: '/order-status/o/t0ken', status: 200 });
    expect(JSON.parse(lines[0]!)).toMatchObject({
      path: '/order-status/o/[redacted]',
      status: 200,
    });
  });
});
