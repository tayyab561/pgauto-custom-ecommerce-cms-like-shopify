import { describe, expect, it } from 'vitest';
import { createDataProvider, productListQuery } from './data-provider';
import { fakeFetch } from './test-fetch';

describe('productListQuery', () => {
  it('maps Refine paging, filters and sorters onto listProductsQuerySchema', () => {
    expect(
      productListQuery({
        pagination: { currentPage: 3, pageSize: 50 },
        filters: [
          { field: 'search', operator: 'contains', value: '  rim ' },
          { field: 'status', operator: 'eq', value: 'ACTIVE' },
        ],
        sorters: [{ field: 'title', order: 'asc' }],
      }),
    ).toEqual({
      page: 3,
      perPage: 50,
      search: 'rim',
      status: 'ACTIVE',
      brandId: undefined,
      categoryId: undefined,
      sort: 'title',
    });
  });

  it('caps perPage at the API limit and ignores unknown sort fields', () => {
    const query = productListQuery({
      pagination: { currentPage: 0, pageSize: 1000 },
      sorters: [{ field: 'priceMinor', order: 'desc' }],
    });
    expect(query.perPage).toBe(100);
    expect(query.page).toBe(1);
    expect(query.sort).toBeUndefined();
  });

  it('writes a descending sort with a leading minus', () => {
    expect(productListQuery({ sorters: [{ field: 'updatedAt', order: 'desc' }] }).sort).toBe(
      '-updatedAt',
    );
  });
});

describe('createDataProvider', () => {
  it('lists products from the paged endpoint', async () => {
    const { fetcher, calls } = fakeFetch([
      { status: 200, body: { items: [{ id: 'p1' }], total: 41 } },
    ]);
    const result = await createDataProvider(fetcher).getList({
      resource: 'products',
      pagination: { currentPage: 2, pageSize: 20 },
    });
    expect(result).toEqual({ data: [{ id: 'p1' }], total: 41 });
    expect(calls[0]!.url).toBe('/api/v1/products?page=2&perPage=20');
  });

  it('lists brands, categories and shipping rates whole', async () => {
    const { fetcher, calls } = fakeFetch([
      { status: 200, body: { items: [{ id: 'b1' }, { id: 'b2' }] } },
      { status: 200, body: { items: [] } },
    ]);
    const provider = createDataProvider(fetcher);
    expect(await provider.getList({ resource: 'brands' })).toEqual({
      data: [{ id: 'b1' }, { id: 'b2' }],
      total: 2,
    });
    await provider.getList({ resource: 'shipping-rates' });
    expect(calls.map((c) => c.url)).toEqual(['/api/v1/brands', '/api/v1/shipping-rates']);
  });

  it('finds one shipping rate in the list (the API has no GET by id) and 404s a missing one', async () => {
    const { fetcher } = fakeFetch([
      { status: 200, body: { items: [{ id: 'r1', name: 'Standard' }] } },
      { status: 200, body: { items: [] } },
    ]);
    const provider = createDataProvider(fetcher);
    expect((await provider.getOne({ resource: 'shipping-rates', id: 'r1' })).data).toEqual({
      id: 'r1',
      name: 'Standard',
    });
    await expect(provider.getOne({ resource: 'shipping-rates', id: 'r1' })).rejects.toMatchObject({
      statusCode: 404,
    });
  });

  it('uses PATCH for products and variants, PUT for shipping rates, and encodes ids', async () => {
    const { fetcher, calls } = fakeFetch([
      { status: 200, body: {} },
      { status: 200, body: {} },
      { status: 200, body: {} },
    ]);
    const provider = createDataProvider(fetcher);
    await provider.update({ resource: 'products', id: 'a/b', variables: { title: 'T' } });
    await provider.update({ resource: 'variants', id: 'v1', variables: { priceMinor: 100 } });
    await provider.update({ resource: 'shipping-rates', id: 'r1', variables: { kind: 'FLAT' } });
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      'PATCH /api/v1/products/a%2Fb',
      'PATCH /api/v1/variants/v1',
      'PUT /api/v1/shipping-rates/r1',
    ]);
  });

  it('refuses calls the admin has no route for instead of guessing a URL', async () => {
    const provider = createDataProvider(fakeFetch([]).fetcher);
    await expect(provider.deleteOne({ resource: 'brands', id: 'b1' })).rejects.toThrow(
      /no "delete"/,
    );
    await expect(provider.getList({ resource: 'admin-users' })).rejects.toThrow(/no "list"/);
  });
});
