import type { NextConfig } from 'next';

const apiUrl = (process.env.API_URL ?? 'http://localhost:4000').replace(/\/+$/, '');

const nextConfig: NextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,

  /**
   * The admin calls the API on its own origin (`/api/v1/...`), so the admin
   * session cookie is first-party (`sameSite=lax`) and there is no CORS.
   * In production the Caddy edge sends `/api/v1/*` on the admin host straight
   * to the API (deploy/edge/sites), so this rewrite only serves `next dev`
   * and any setup without the edge. Unlike the storefront, the whole API is
   * reachable here: every admin route checks the session and permission.
   */
  async rewrites() {
    return [{ source: '/api/v1/:path*', destination: `${apiUrl}/api/v1/:path*` }];
  },

  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'same-origin' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
          { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
          // Admin pages show data per signed-in user: never cache them.
          { key: 'Cache-Control', value: 'private, no-store' },
        ],
      },
    ];
  },
};

export default nextConfig;
