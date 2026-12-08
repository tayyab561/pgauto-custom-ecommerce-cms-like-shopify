import type {
  BaseRecord,
  CrudFilter,
  CrudSort,
  DataProvider,
  GetListParams,
} from '@refinedev/core';
import { ApiError, apiFetch } from './api';

/**
 * Maps Refine's resource calls onto the API's routes. Only the resources the
 * admin has screens for are listed; anything else is a programming error and
 * throws rather than guessing a URL.
 *
 * - products: server-side paging, search, status filter and sort.
 * - shipping-rates, brands, categories, collections: the API returns every row (tens at
 *   most), so they are listed whole.
 * - variants: update only (PATCH), from the product edit screen.
 */

type ListShape = 'paged' | 'all';
interface ResourceRoute {
  path: string;
  list?: ListShape;
  getOne?: 'route' | 'from-list';
  update?: 'PATCH' | 'PUT';
  create?: boolean;
  delete?: boolean;
}

export const RESOURCES: Record<string, ResourceRoute> = {
  products: {
    path: '/products',
    list: 'paged',
    getOne: 'route',
    update: 'PATCH',
    create: true,
    delete: true,
  },
  'shipping-rates': {
    path: '/shipping-rates',
    list: 'all',
    getOne: 'from-list',
    update: 'PUT',
    create: true,
    delete: true,
  },
  brands: { path: '/brands', list: 'all' },
  categories: { path: '/categories', list: 'all' },
  collections: { path: '/collections', list: 'all' },
  variants: { path: '/variants', getOne: 'route', update: 'PATCH' },
};

function route(resource: string, capability: keyof ResourceRoute): ResourceRoute {
  const entry = RESOURCES[resource];
  if (!entry || !entry[capability]) {
    throw new Error(`The admin has no "${String(capability)}" for resource "${resource}"`);
  }
  return entry;
}

const PRODUCT_SORTS = new Set(['title', 'createdAt', 'updatedAt']);

function filterValue(filters: CrudFilter[] | undefined, field: string): string | undefined {
  for (const filter of filters ?? []) {
    if (
      'field' in filter &&
      filter.field === field &&
      filter.value !== undefined &&
      filter.value !== null
    ) {
      const value = String(filter.value).trim();
      return value || undefined;
    }
  }
  return undefined;
}

/** The query string for `GET /products` (listProductsQuerySchema), from Refine's list params. */
export function productListQuery(
  params: Pick<GetListParams, 'pagination' | 'filters' | 'sorters'>,
) {
  const sorter: CrudSort | undefined = params.sorters?.find((s) => PRODUCT_SORTS.has(s.field));
  const perPage = Math.min(100, Math.max(1, params.pagination?.pageSize ?? 25));
  return {
    page: Math.max(1, params.pagination?.currentPage ?? 1),
    perPage,
    search: filterValue(params.filters, 'search'),
    status: filterValue(params.filters, 'status'),
    brandId: filterValue(params.filters, 'brandId'),
    categoryId: filterValue(params.filters, 'categoryId'),
    sort: sorter ? `${sorter.order === 'desc' ? '-' : ''}${sorter.field}` : undefined,
  };
}

export function createDataProvider(
  fetcher: typeof fetch = (...args) => fetch(...args),
): DataProvider {
  const listAll = async (resource: string) => {
    const { path } = route(resource, 'list');
    const body = await apiFetch<{ items: BaseRecord[] }>(path, {}, fetcher);
    return body.items;
  };

  return {
    getApiUrl: () => '/api/v1',

    async getList<TData extends BaseRecord = BaseRecord>(params: GetListParams) {
      const entry = route(params.resource, 'list');
      if (entry.list === 'paged') {
        const body = await apiFetch<{ items: TData[]; total: number }>(
          entry.path,
          { query: productListQuery(params) },
          fetcher,
        );
        return { data: body.items, total: body.total };
      }
      const items = (await listAll(params.resource)) as TData[];
      return { data: items, total: items.length };
    },

    async getOne<TData extends BaseRecord = BaseRecord>({
      resource,
      id,
    }: {
      resource: string;
      id: string | number;
    }) {
      const entry = route(resource, 'getOne');
      if (entry.getOne === 'from-list') {
        const found = (await listAll(resource)).find((row) => String(row.id) === String(id));
        if (!found) throw new ApiError(404, 'Not found', null);
        return { data: found as TData };
      }
      const data = await apiFetch<TData>(
        `${entry.path}/${encodeURIComponent(String(id))}`,
        {},
        fetcher,
      );
      return { data };
    },

    async create<TData extends BaseRecord = BaseRecord, TVariables = object>({
      resource,
      variables,
    }: {
      resource: string;
      variables: TVariables;
    }) {
      const { path } = route(resource, 'create');
      const data = await apiFetch<TData>(path, { method: 'POST', body: variables }, fetcher);
      return { data };
    },

    async update<TData extends BaseRecord = BaseRecord, TVariables = object>({
      resource,
      id,
      variables,
    }: {
      resource: string;
      id: string | number;
      variables: TVariables;
    }) {
      const entry = route(resource, 'update');
      const data = await apiFetch<TData>(
        `${entry.path}/${encodeURIComponent(String(id))}`,
        { method: entry.update, body: variables },
        fetcher,
      );
      return { data };
    },

    async deleteOne<TData extends BaseRecord = BaseRecord>({
      resource,
      id,
    }: {
      resource: string;
      id: string | number;
    }) {
      const { path } = route(resource, 'delete');
      await apiFetch<void>(
        `${path}/${encodeURIComponent(String(id))}`,
        { method: 'DELETE' },
        fetcher,
      );
      return { data: { id } as unknown as TData };
    },
  };
}
