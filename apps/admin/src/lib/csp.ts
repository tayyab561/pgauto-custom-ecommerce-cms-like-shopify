/**
 * Admin Content-Security-Policy. Same scheme as the storefront
 * (apps/storefront/src/lib/csp.ts): a fresh nonce per request, stamped by
 * Next.js on its own scripts, so an injected script does not run. An XSS in
 * the admin is a takeover of the store, so the admin allows no third-party
 * script, frame or connection at all.
 *
 * Images: product images come from the S3/CDN origin, which this app does not
 * know at build time, so any https image is allowed (images cannot run code).
 */
export function buildAdminCsp(nonce: string, options: { dev: boolean }): string {
  const directives: Record<string, string[]> = {
    'default-src': ["'self'"],
    'script-src': [
      "'self'",
      `'nonce-${nonce}'`,
      "'strict-dynamic'",
      // Next's dev server (React refresh) evaluates code; never in production.
      ...(options.dev ? ["'unsafe-eval'"] : []),
    ],
    'style-src': ["'self'", "'unsafe-inline'"],
    'img-src': ["'self'", 'data:', 'blob:', 'https:', ...(options.dev ? ['http:'] : [])],
    'font-src': ["'self'", 'data:'],
    'connect-src': ["'self'", ...(options.dev ? ['ws:'] : [])],
    'frame-src': ["'none'"],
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
