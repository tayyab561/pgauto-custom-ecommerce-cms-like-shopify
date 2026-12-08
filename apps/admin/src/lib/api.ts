/**
 * The admin's only way to the API: same origin (`/api/v1/...`), cookie
 * credentials, JSON in and out. Failures become `ApiError`, which matches
 * Refine's `HttpError` shape (message, statusCode, errors by field), so
 * Refine's hooks and our forms read the same object.
 */

export type FieldErrors = Record<string, string>;

export class ApiError extends Error {
  readonly statusCode: number;
  readonly code: string | null;
  readonly errors: FieldErrors;

  constructor(statusCode: number, message: string, code: string | null, errors: FieldErrors = {}) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
    this.errors = errors;
  }
}

export interface ApiRequest {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  body?: unknown;
  /** Multipart upload (media). The browser sets the content type and boundary. */
  form?: FormData;
  query?: Record<string, string | number | undefined | null>;
}

export function apiPath(path: string, query: ApiRequest['query'] = {}): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    params.set(key, String(value));
  }
  const qs = params.toString();
  return `/api/v1${path}${qs ? `?${qs}` : ''}`;
}

export async function apiFetch<T>(
  path: string,
  request: ApiRequest = {},
  fetcher: typeof fetch = fetch,
): Promise<T> {
  let response: Response;
  try {
    response = await fetcher(apiPath(path, request.query), {
      method: request.method ?? 'GET',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        accept: 'application/json',
        ...(request.body !== undefined && !request.form
          ? { 'content-type': 'application/json' }
          : {}),
      },
      body: request.form ?? (request.body !== undefined ? JSON.stringify(request.body) : undefined),
    });
  } catch {
    throw new ApiError(0, 'Could not reach the server. Check your connection and try again.', null);
  }

  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (response.ok) return body as T;
  throw toApiError(response.status, body);
}

/** Turns an API error body (see apps/api error.filter.ts and zod-body.pipe.ts) into an ApiError. */
export function toApiError(status: number, body: unknown): ApiError {
  const record = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code : null;

  const errors: FieldErrors = {};
  if (Array.isArray(record.errors)) {
    for (const issue of record.errors) {
      if (!issue || typeof issue !== 'object') continue;
      const { path, message } = issue as { path?: unknown; message?: unknown };
      if (typeof message !== 'string') continue;
      const key = typeof path === 'string' && path ? path : '_';
      // Keep the first message per field: it's the one the user can act on.
      errors[key] ??= message;
    }
  }

  return new ApiError(status, describeStatus(status, record), code, errors);
}

function describeStatus(status: number, body: Record<string, unknown>): string {
  switch (status) {
    case 401:
      return 'Your session has ended. Sign in again.';
    case 403:
      return 'Your role is not allowed to do that.';
    case 429:
      return 'Too many attempts. Wait a few minutes and try again.';
  }
  const message = body.message;
  if (typeof message === 'string' && message) return message;
  if (Array.isArray(message) && typeof message[0] === 'string') return message[0];
  return status >= 500
    ? 'The server had a problem. Try again in a moment.'
    : `The request failed (${status}).`;
}
