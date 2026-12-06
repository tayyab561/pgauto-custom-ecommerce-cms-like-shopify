import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import type { NextFunction, Request, Response } from 'express';
import { requestContext, requestIdOf, type AccessLogEntry } from './access-log';

function fakeExchange(url: string, headers: Record<string, string> = {}) {
  const req = {
    method: 'GET',
    url,
    originalUrl: url,
    path: url.split('?')[0],
    headers,
    ip: '203.0.113.9',
  } as unknown as Request;
  const res = Object.assign(new EventEmitter(), {
    statusCode: 200,
    headers: {} as Record<string, string>,
    setHeader(name: string, value: string) {
      this.headers[name] = value;
    },
  });
  return { req, res: res as unknown as Response & { headers: Record<string, string> } };
}

describe('request context and access log (pre-launch)', () => {
  it('gives each request an id, echoed in X-Request-Id', () => {
    const { req, res } = fakeExchange('/api/v1/storefront/nav');
    let called = false;
    requestContext()(req, res, (() => (called = true)) as NextFunction);
    expect(called).toBe(true);
    expect(requestIdOf(req)).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.headers['X-Request-Id']).toBe(requestIdOf(req));
  });

  it('keeps a well-formed incoming id and replaces anything else', () => {
    const good = fakeExchange('/x', { 'x-request-id': 'caddy-1234abcd' });
    requestContext()(good.req, good.res, () => undefined);
    expect(requestIdOf(good.req)).toBe('caddy-1234abcd');

    const bad = fakeExchange('/x', { 'x-request-id': '<script>alert(1)</script>' });
    requestContext()(bad.req, bad.res, () => undefined);
    expect(requestIdOf(bad.req)).not.toContain('<');
  });

  it('logs the path without query string or order-status token', () => {
    const entries: AccessLogEntry[] = [];
    const { req, res } = fakeExchange('/api/v1/order-status/ord_1/s3cr3t-token?ref=email');
    requestContext((e) => entries.push(e))(req, res, () => undefined);
    res.statusCode = 404;
    res.emit('finish');
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      method: 'GET',
      path: '/api/v1/order-status/ord_1/[redacted]',
      status: 404,
      ip: '203.0.113.9',
    });
    expect(JSON.stringify(entries)).not.toContain('s3cr3t');
    expect(entries[0]!.durationMs).toBeGreaterThanOrEqual(0);
  });

  it('does not log health probes', () => {
    const entries: AccessLogEntry[] = [];
    const { req, res } = fakeExchange('/api/v1/health/ready');
    requestContext((e) => entries.push(e))(req, res, () => undefined);
    res.emit('finish');
    expect(entries).toHaveLength(0);
  });
});
