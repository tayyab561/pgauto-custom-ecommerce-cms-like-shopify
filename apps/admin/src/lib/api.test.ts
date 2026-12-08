import { describe, expect, it } from 'vitest';
import { ApiError, apiFetch, apiPath, toApiError } from './api';
import { fakeFetch } from './test-fetch';

describe('apiPath', () => {
  it('prefixes /api/v1 and drops empty query values', () => {
    expect(apiPath('/products', { page: 2, search: '', status: undefined, sort: '-title' })).toBe(
      '/api/v1/products?page=2&sort=-title',
    );
    expect(apiPath('/brands')).toBe('/api/v1/brands');
  });
});

describe('apiFetch', () => {
  it('sends JSON with same-origin credentials and returns the body', async () => {
    const { fetcher, calls } = fakeFetch([{ status: 201, body: { id: 'p1' } }]);
    const data = await apiFetch<{ id: string }>(
      '/products',
      { method: 'POST', body: { title: 'X' } },
      fetcher,
    );
    expect(data).toEqual({ id: 'p1' });
    expect(calls[0]).toMatchObject({
      url: '/api/v1/products',
      method: 'POST',
      body: { title: 'X' },
      credentials: 'same-origin',
    });
  });

  it('sends an upload as multipart, letting the browser set the boundary', async () => {
    let seen: RequestInit | undefined;
    const fetcher = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      seen = init;
      return new Response(JSON.stringify({ id: 'm1' }), { status: 201 });
    }) as typeof fetch;
    const form = new FormData();
    form.append('file', new Blob(['x'], { type: 'image/png' }), 'x.png');
    await expect(apiFetch('/media', { method: 'POST', form }, fetcher)).resolves.toEqual({
      id: 'm1',
    });
    expect(seen?.body).toBe(form);
    expect(seen?.headers).not.toHaveProperty('content-type');
  });

  it('returns null for an empty 204', async () => {
    const { fetcher } = fakeFetch([{ status: 204 }]);
    await expect(apiFetch('/products/p1', { method: 'DELETE' }, fetcher)).resolves.toBeNull();
  });

  it('throws an ApiError with field errors from a validation failure', async () => {
    const { fetcher } = fakeFetch([
      {
        status: 400,
        body: {
          message: 'Validation failed',
          errors: [
            { path: 'variants.0.sku', message: 'Too short' },
            { path: 'variants.0.sku', message: 'Second message' },
            { path: '', message: 'Whole body' },
          ],
        },
      },
    ]);
    const error = await apiFetch('/products', { method: 'POST', body: {} }, fetcher).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({
      statusCode: 400,
      message: 'Validation failed',
      errors: { 'variants.0.sku': 'Too short', _: 'Whole body' },
    });
  });

  it('turns a network failure into status 0, not an unhandled TypeError', async () => {
    const fetcher = (async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof fetch;
    await expect(apiFetch('/brands', {}, fetcher)).rejects.toMatchObject({ statusCode: 0 });
  });
});

describe('toApiError', () => {
  it('uses fixed wording for 401, 403 and 429 whatever the body says', () => {
    expect(toApiError(401, { message: 'Unauthorized' }).message).toMatch(/session has ended/);
    expect(toApiError(403, { message: 'Forbidden resource' }).message).toMatch(
      /role is not allowed/,
    );
    expect(toApiError(429, {}).message).toMatch(/Too many attempts/);
  });

  it("keeps the API's message and code for domain errors", () => {
    const error = toApiError(409, { message: 'SKU X is already in use', code: 'SKU_TAKEN' });
    expect(error.message).toBe('SKU X is already in use');
    expect(error.code).toBe('SKU_TAKEN');
  });

  it('never shows a 500 body to the user', () => {
    expect(toApiError(500, null).message).toMatch(/server had a problem/);
  });
});
