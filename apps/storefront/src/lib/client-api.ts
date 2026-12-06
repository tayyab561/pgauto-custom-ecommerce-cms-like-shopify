/**
 * Browser calls to the API through the storefront's own origin
 * (`/api/v1/...`, proxied by next.config.ts), so the session and cart
 * cookies are first-party and `sameSite=lax` holds.
 */

export interface ApiFailure {
  ok: false;
  status: number;
  code: string | null;
  message: string;
  body: Record<string, unknown>;
}

export type ApiResult<T> = { ok: true; status: number; data: T } | ApiFailure;

export async function callApi<T>(
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  fetcher: typeof fetch = fetch,
): Promise<ApiResult<T>> {
  let response: Response;
  try {
    response = await fetcher(`/api/v1${path}`, {
      method: init.method ?? 'GET',
      credentials: 'same-origin',
      headers: {
        accept: 'application/json',
        ...(init.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...init.headers,
      },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    });
  } catch {
    return failure(0, null, 'We could not reach the store. Check your connection and try again.');
  }
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (response.ok) return { ok: true, status: response.status, data: body as T };

  const record = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const code = typeof record.code === 'string' ? record.code : null;
  return failure(response.status, code, describeFailure(response.status, code, record), record);
}

function failure(
  status: number,
  code: string | null,
  message: string,
  body: Record<string, unknown> = {},
): ApiFailure {
  return { ok: false, status, code, message, body };
}

/** Shopper-facing wording for the error codes the API documents. */
export function describeFailure(
  status: number,
  code: string | null,
  body: Record<string, unknown> = {},
): string {
  switch (code) {
    case 'QUANTITY_RULE':
    case 'UNAVAILABLE':
    case 'OUT_OF_STOCK':
    case 'INSUFFICIENT_STOCK':
      return typeof body.message === 'string' ? body.message : 'That quantity is not available.';
    case 'CART_PROBLEMS':
      return 'Some items in your cart need attention before you can continue.';
    case 'CHECKOUT_INCOMPLETE':
      return 'Please complete your email, shipping address and shipping method.';
    case 'TOTAL_CHANGED':
      return 'Your total changed while you were checking out. Please review it and try again.';
    case 'CART_CHANGED':
      return 'Your cart changed. Please review your order and try again.';
    case 'CHECKOUT_COMPLETED':
      return 'This order has already been placed.';
    case 'TOTAL_BELOW_MINIMUM':
      return 'Orders must total at least $0.50.';
    case 'TAX_ADDRESS_INVALID':
      return 'We could not calculate tax for that address. Please check it.';
    case 'TAX_UNAVAILABLE':
      return 'Tax calculation is temporarily unavailable. Please try again in a moment.';
    case 'ORDER_NOT_PAYABLE':
      return 'This order can no longer be paid. Please return to your cart and place it again.';
    case 'ORDER_ALREADY_PAID':
      return 'This order has already been paid.';
    case 'PAYMENT_PROVIDER_ERROR':
      return 'Our payment provider is not responding. Please try again shortly.';
  }
  if (status === 400) return 'Please check the highlighted details.';
  if (status === 401) return 'Please sign in.';
  if (status === 404) return 'Not found.';
  if (status === 429) return 'Too many attempts. Please wait a few minutes and try again.';
  return 'Something went wrong. Please try again.';
}

/** Field errors from a 400 (`errors: [{path, message}]`), keyed by path. */
export function fieldErrors(failure: ApiFailure): Record<string, string> {
  const errors = Array.isArray(failure.body.errors) ? failure.body.errors : [];
  const out: Record<string, string> = {};
  for (const entry of errors as Array<{ path?: unknown; message?: unknown }>) {
    if (typeof entry.path === 'string' && typeof entry.message === 'string') {
      out[entry.path] ??= entry.message;
    }
  }
  return out;
}
