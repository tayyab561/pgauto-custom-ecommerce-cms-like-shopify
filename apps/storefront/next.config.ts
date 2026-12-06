import type { NextConfig } from 'next';
import { LEGACY_REDIRECTS } from './src/lib/legacy-redirects';
import { PROXIED_API_PREFIXES } from './src/lib/proxy';
import { ORDER_STATUS_HEADERS } from './src/lib/csp';

const apiUrl = (process.env.API_URL ?? 'http://localhost:4000').replace(/\/+$/, '');

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,

  /**
   * The browser talks to the API through this origin, so the cart and
   * session cookies are first-party (`sameSite=lax`, no third-party cookie
   * rules) and there is no CORS preflight. Only shopper routes are proxied:
   * admin, webhook and internal routes are not reachable through the
   * storefront at all. See src/lib/proxy.ts.
   */
  async rewrites() {
    return PROXIED_API_PREFIXES.map((prefix) => ({
      source: `/api/v1/${prefix}/:path*`,
      destination: `${apiUrl}/api/v1/${prefix}/:path*`,
    }));
  },

  async redirects() {
    return LEGACY_REDIRECTS;
  },

  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
        ],
      },
      // After the catch-all, so these win (the last matching key overrides).
      // middleware.ts sets them too; this covers responses it doesn't run for.
      { source: '/orders/status/:path*', headers: ORDER_STATUS_HEADERS },
    ];
  },
};

export default nextConfig;
