import type { ZodType } from 'zod';

/**
 * Server-side reads from the API (server components, sitemap). The browser
 * never calls these: it goes through the same-origin `/api/v1` proxy
 * (next.config.ts) so cookies stay first-party.
 *
 * Every response is parsed with the shared zod schema — the API/storefront
 * boundary is validated like any other (CLAUDE.md).
 */

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

export function apiBaseUrl(): string {
  return (process.env.API_URL ?? 'http://localhost:4000').replace(/\/+$/, '');
}

export interface ReadOptions {
  /**
   * Seconds to cache in Next's data cache, or 0 for none. Product pages use
   * 0: the buy box and JSON-LD must show the current snapshot (a stale "in
   * stock" is what got the store suspended from Merchant Center before).
   */
  revalidate: number;
}

export async function apiGet<T>(
  path: string,
  schema: ZodType<T>,
  options: ReadOptions,
): Promise<T> {
  const response = await fetch(`${apiBaseUrl()}/api/v1${path}`, {
    headers: { accept: 'application/json' },
    ...(options.revalidate > 0
      ? { next: { revalidate: options.revalidate } }
      : { cache: 'no-store' as const }),
  });
  if (!response.ok) throw new ApiError(response.status, `GET ${path} → ${response.status}`);
  const parsed = schema.safeParse(await response.json());
  if (!parsed.success) {
    throw new ApiError(502, `GET ${path}: response does not match the storefront contract`);
  }
  return parsed.data;
}

/** Like apiGet, but a 404 is null (the page then calls notFound()). */
export async function apiGetOrNull<T>(
  path: string,
  schema: ZodType<T>,
  options: ReadOptions,
): Promise<T | null> {
  try {
    return await apiGet(path, schema, options);
  } catch (err) {
    if (err instanceof ApiError && err.status === 404) return null;
    throw err;
  }
}
