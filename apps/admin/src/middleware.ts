import { NextResponse, type NextRequest } from 'next/server';
import { buildAdminCsp, makeNonce } from './lib/csp';

/**
 * Per-request CSP (lib/csp.ts). The policy goes on the request too: that is
 * where Next.js reads the nonce to stamp on its own scripts.
 */
export function middleware(request: NextRequest): NextResponse {
  const nonce = makeNonce();
  const csp = buildAdminCsp(nonce, { dev: process.env.NODE_ENV !== 'production' });

  const requestHeaders = new Headers(request.headers);
  requestHeaders.set('x-nonce', nonce);
  requestHeaders.set('Content-Security-Policy', csp);

  const response = NextResponse.next({ request: { headers: requestHeaders } });
  response.headers.set('Content-Security-Policy', csp);
  return response;
}

export const config = {
  // Pages only: not the proxied API, static assets, or prefetches.
  matcher: [
    {
      source: '/((?!api/|_next/static|_next/image|favicon.ico).*)',
      missing: [
        { type: 'header', key: 'next-router-prefetch' },
        { type: 'header', key: 'purpose', value: 'prefetch' },
      ],
    },
  ],
};
