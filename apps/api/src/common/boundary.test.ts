import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ArgumentsHost } from '@nestjs/common';
import sharp from 'sharp';
import { Prisma } from '@pgautohub/db';
import { ZodError } from 'zod';
import { createAdmin, createHarness, http, loginAdmin, type Harness } from '../../test/harness';
import { ErrorFilter } from './error.filter';

/**
 * Hardening pass 1 — the HTTP boundary. Malformed input is a 400 (not a 500
 * that leaks a stack), races on unique keys are a 409, and every response
 * carries the baseline security headers.
 */

let h: Harness;
let cookie: string;

beforeAll(async () => {
  h = await createHarness();
  const owner = await createAdmin(h.prisma, 'OWNER');
  cookie = await loginAdmin(h.app, owner.email);
});

afterAll(async () => {
  await h.close();
});

/** Runs the filter against a fake response and returns what it sent. */
function filter(exception: unknown): { status: number; body: Record<string, unknown> } {
  const sent = { status: 0, body: {} as Record<string, unknown> };
  const res = {
    status(code: number) {
      sent.status = code;
      return this;
    },
    json(body: Record<string, unknown>) {
      sent.body = body;
      return this;
    },
  };
  const req = { method: 'GET', url: '/api/v1/test', originalUrl: '/api/v1/test' };
  const host = {
    switchToHttp: () => ({ getResponse: () => res, getRequest: () => req }),
  } as unknown as ArgumentsHost;
  new ErrorFilter().catch(exception, host);
  return sent;
}

describe('error mapping', () => {
  it('turns a bad query string into a 400, not a 500', async () => {
    const res = await http(h.app)
      .get('/api/v1/products?perPage=abc')
      .set('Cookie', cookie)
      .expect(400);
    expect(res.body.errors?.[0]?.path).toBe('perPage');
    await http(h.app).get('/api/v1/media?page=0').set('Cookie', cookie).expect(400);
    await http(h.app).get('/api/v1/products?sort=password').set('Cookie', cookie).expect(400);
  });

  it('maps unique-key races to 409 and vanished rows to 404', () => {
    const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed on sku', {
      code: 'P2002',
      clientVersion: 'test',
    });
    const p2025 = new Prisma.PrismaClientKnownRequestError('Record to update not found', {
      code: 'P2025',
      clientVersion: 'test',
    });
    expect(filter(p2002).status).toBe(409);
    expect(JSON.stringify(filter(p2002).body)).not.toContain('sku');
    expect(filter(p2025).status).toBe(404);
  });

  it('maps a stray ZodError to a 400 with paths', () => {
    const result = filter(
      new ZodError([{ code: 'custom', path: ['email'], message: 'bad', input: 1 }]),
    );
    expect(result.status).toBe(400);
    expect(JSON.stringify(result.body)).toContain('email');
  });

  it('says nothing about internals on an unexpected error', () => {
    const result = filter(new Error('connect ECONNREFUSED 10.0.0.5:5432 password=hunter2'));
    expect(result.status).toBe(500);
    expect(JSON.stringify(result.body)).not.toMatch(/ECONNREFUSED|hunter2|5432/);
  });

  it('returns 400, not 500, when an upload has no file', async () => {
    await http(h.app).post('/api/v1/imports').set('Cookie', cookie).expect(400);
    await http(h.app).post('/api/v1/media').set('Cookie', cookie).expect(400);
  });

  it('validates the fields sent alongside a media upload', async () => {
    // A valid image, so the refusal can only come from the field validation.
    const image = await sharp({
      create: { width: 8, height: 8, channels: 3, background: { r: 1, g: 2, b: 3 } },
    })
      .png()
      .toBuffer();
    const res = await http(h.app)
      .post('/api/v1/media')
      .set('Cookie', cookie)
      .field('folder', '../../etc')
      .attach('file', image, 'x.png')
      .expect(400);
    expect(res.body.errors?.[0]?.path).toBe('folder');
  });
});

describe('security headers', () => {
  it('are set on every response and the framework is not advertised', async () => {
    const res = await http(h.app).get('/api/v1/health').expect(200);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['referrer-policy']).toBe('no-referrer');
    expect(res.headers['content-security-policy']).toContain("default-src 'none'");
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('are set on error responses too', async () => {
    const res = await http(h.app).get('/api/v1/products').expect(401);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });
});

describe('request ids and readiness (pre-launch)', () => {
  it('every response, errors included, carries an X-Request-Id; a well-formed incoming one is kept', async () => {
    const ok = await http(h.app).get('/api/v1/health').expect(200);
    expect(ok.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    const denied = await http(h.app).get('/api/v1/products').expect(401);
    expect(denied.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
    expect(denied.headers['x-request-id']).not.toBe(ok.headers['x-request-id']);
    const traced = await http(h.app)
      .get('/api/v1/health')
      .set('X-Request-Id', 'caddy-0123456789')
      .expect(200);
    expect(traced.headers['x-request-id']).toBe('caddy-0123456789');
  });

  it('readiness answers against the real database and Redis', async () => {
    const res = await http(h.app).get('/api/v1/health/ready').expect(200);
    expect(res.body).toEqual({ status: 'ok', checks: { database: 'ok', redis: 'ok' } });
  });
});
