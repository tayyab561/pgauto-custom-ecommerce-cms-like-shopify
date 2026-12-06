/**
 * Emailed links carry their one-time token in the URL fragment
 * (`/account/reset-password#token=…`): fragments are never sent to a server,
 * so the token stays out of access logs, proxies and Referer headers.
 */
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export function readFragmentToken(hash: string): string | null {
  const params = new URLSearchParams(hash.replace(/^#/, ''));
  const token = params.get('token');
  return token && TOKEN.test(token) ? token : null;
}
