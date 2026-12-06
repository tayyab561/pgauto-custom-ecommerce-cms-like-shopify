/**
 * API route prefixes the storefront proxies at `/api/v1/<prefix>/…`
 * (next.config.ts). An allowlist: anything not here — `/products` (admin),
 * `/orders` (admin), `/webhooks`, `/auth/admin`, `/inventory`… — is a 404 on
 * the storefront's origin.
 *
 * `carts` covers only `/carts/current` in practice: the admin cart list at
 * `/carts` needs an admin session, which never exists on this origin.
 */
export const PROXIED_API_PREFIXES = [
  'carts/current',
  'checkouts',
  'auth/customer',
  'account',
  'order-status',
  'storefront',
] as const;

/** Whether an `/api/v1/...` path would be proxied (mirrors the rewrite rules). */
export function isProxiedApiPath(pathname: string): boolean {
  const rest = pathname.replace(/^\/api\/v1\//, '');
  if (rest === pathname) return false;
  return PROXIED_API_PREFIXES.some((prefix) => rest === prefix || rest.startsWith(`${prefix}/`));
}
