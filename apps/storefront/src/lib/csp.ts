/**
 * Storefront Content-Security-Policy (pre-launch pass).
 *
 * Nonce-based: middleware.ts makes a fresh nonce per request and Next.js puts
 * it on every script it renders (it reads the nonce from the request's CSP
 * header). `'strict-dynamic'` then lets those scripts load others: the
 * Stripe.js loader in lib/stripe-js.ts adds a script tag at run time.
 * A script injected by an attacker has no nonce and does not run.
 *
 * Stripe sources are Stripe's documented list for Stripe.js and the Payment
 * Element: js.stripe.com (script and iframes), hooks.stripe.com (3-D Secure
 * redirect iframes), api.stripe.com (XHR). JSON-LD `<script type=
 * "application/ld+json">` is a data block, not run, so CSP doesn't block it.
 *
 * Images: product images come from the S3/CDN origin (S3_PUBLIC_URL), which
 * the storefront doesn't know, so any https image is allowed. Images cannot
 * run code; the scripts and frames that can are pinned.
 *
 * Styles allow 'unsafe-inline': React `style` attributes and Next's injected
 * styles need it, and CSS injection is far less dangerous than script.
 */
export function buildCsp(nonce: string, options: { dev: boolean }): string {
  const directives: Record<string, string[]> = {
    'default-src': ["'self'"],
    'script-src': [
      "'self'",
      `'nonce-${nonce}'`,
      "'strict-dynamic'",
      'https://js.stripe.com',
      'https://*.js.stripe.com',
      // Next's dev server (React refresh) evaluates code; never in production.
      ...(options.dev ? ["'unsafe-eval'"] : []),
    ],
    'style-src': ["'self'", "'unsafe-inline'"],
    'img-src': ["'self'", 'data:', 'blob:', 'https:', ...(options.dev ? ['http:'] : [])],
    'font-src': ["'self'", 'data:'],
    'connect-src': [
      "'self'",
      'https://api.stripe.com',
      ...(options.dev ? ['ws:', 'http://localhost:*'] : []),
    ],
    'frame-src': ['https://js.stripe.com', 'https://*.js.stripe.com', 'https://hooks.stripe.com'],
    'object-src': ["'none'"],
    'base-uri': ["'none'"],
    'form-action': ["'self'"],
    'frame-ancestors': ["'none'"],
  };
  const policy = Object.entries(directives).map(([name, values]) => `${name} ${values.join(' ')}`);
  if (!options.dev) policy.push('upgrade-insecure-requests');
  return policy.join('; ');
}

/** 128 random bits, base64. Web Crypto, so it runs in the edge middleware runtime. */
export function makeNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

/**
 * Extra headers for order-status pages (`/orders/status/:id/:token`). The
 * token in the path is the only thing guarding the order, so:
 * - no Referer at all, not even to our own origin (the browser would send
 *   the full URL with every same-origin request, e.g. the status poll);
 * - no caching by the browser or any shared cache;
 * - never indexed.
 */
export const ORDER_STATUS_HEADERS: { key: string; value: string }[] = [
  { key: 'Referrer-Policy', value: 'no-referrer' },
  { key: 'Cache-Control', value: 'private, no-store' },
  { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
];

export function isOrderStatusPath(pathname: string): boolean {
  return pathname.startsWith('/orders/status/');
}
