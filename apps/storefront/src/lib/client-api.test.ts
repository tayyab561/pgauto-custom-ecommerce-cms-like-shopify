import { describe, expect, it, vi } from 'vitest';
import { callApi, describeFailure, fieldErrors } from './client-api';

const reply = (status: number, body: unknown) =>
  vi.fn(async () => new Response(body === undefined ? '' : JSON.stringify(body), { status }));

describe('callApi', () => {
  it('calls the same-origin proxy with JSON and returns the data', async () => {
    const fetcher = reply(200, { cart: null });
    const result = await callApi(
      '/carts/current/lines',
      { method: 'POST', body: { variantId: 'v', quantity: 4 } },
      fetcher,
    );
    expect(result).toEqual({ ok: true, status: 200, data: { cart: null } });
    const [url, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/v1/carts/current/lines');
    expect(init).toMatchObject({ method: 'POST', credentials: 'same-origin' });
    expect(JSON.parse(init.body as string)).toEqual({ variantId: 'v', quantity: 4 });
  });

  it('maps a documented error code to shopper wording', async () => {
    const result = await callApi(
      '/checkouts/c/orders',
      {},
      reply(409, { code: 'TOTAL_CHANGED', totalMinor: 1 }),
    );
    expect(result).toMatchObject({ ok: false, status: 409, code: 'TOTAL_CHANGED' });
    if (!result.ok) expect(result.message).toMatch(/total changed/i);
  });

  it('survives a network failure and a non-JSON body', async () => {
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    expect(await callApi('/x', {}, down)).toMatchObject({ ok: false, status: 0 });
    const html = vi.fn(async () => new Response('<html>bad gateway</html>', { status: 502 }));
    expect(await callApi('/x', {}, html)).toMatchObject({ ok: false, status: 502, code: null });
  });
});

describe('describeFailure / fieldErrors', () => {
  it('passes through the server message for stock and quantity problems', () => {
    expect(describeFailure(422, 'QUANTITY_RULE', { message: 'Sold in sets of 4' })).toBe(
      'Sold in sets of 4',
    );
    expect(describeFailure(429, null)).toMatch(/too many/i);
  });

  it('collects the first message per field from a 400', () => {
    const errors = fieldErrors({
      ok: false,
      status: 400,
      code: null,
      message: '',
      body: {
        errors: [
          { path: 'email', message: 'Invalid' },
          { path: 'email', message: 'Second' },
        ],
      },
    });
    expect(errors).toEqual({ email: 'Invalid' });
  });
});
