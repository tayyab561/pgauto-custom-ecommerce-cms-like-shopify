import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import cookieParser from 'cookie-parser';
import { ErrorFilter } from './error.filter';
import { requestContext, type AccessLogSink } from './access-log';

/**
 * Everything about the HTTP app that is not a route. Shared by `main.ts` and
 * the test harness, so the suite exercises the same prefix, error mapping and
 * headers production serves — a filter registered only in main.ts would be
 * untested.
 */
/**
 * Which peers may tell the API the client's address in `X-Forwarded-For`
 * (Express `trust proxy`). Hardening pass 3: this was `1` — trust whatever
 * connected, one hop — so anyone reaching the API port directly could put
 * any address in the header and get a fresh rate-limit bucket per request.
 *
 * Default: only proxies on a private network (Caddy, the Next.js storefront)
 * are trusted. Express walks the header from the right, skipping trusted
 * addresses, so Caddy → API and Caddy → Next → API both resolve to the
 * address Caddy wrote, with no hop count to keep in step with the topology.
 * Next's rewrite proxy forwards the header untouched (it adds no entry), so
 * the edge must overwrite a client-sent X-Forwarded-For — Caddy does by
 * default — and neither the Next nor the API port may be public.
 *
 * `TRUST_PROXY` overrides it with a comma-separated list of addresses,
 * subnets or Express names (`loopback`, `linklocal`, `uniquelocal`), or a hop
 * count. "Trust everyone" (`true`, `*`) is refused.
 */
export function trustProxySetting(raw: string | undefined): string | number {
  const value = raw?.trim();
  if (!value) return 'loopback, linklocal, uniquelocal';
  if (/^\d+$/.test(value)) return Number(value);
  if (/^(true|\*)$/i.test(value)) {
    throw new Error('TRUST_PROXY must name the proxies (addresses or subnets), not trust everyone');
  }
  return value;
}

export interface ConfigureAppOptions {
  /** Where access-log entries go (main.ts: the process logger). None = not logged. */
  accessLog?: AccessLogSink;
}

export function configureApp(app: INestApplication, options: ConfigureAppOptions = {}): void {
  app.setGlobalPrefix('api/v1');
  // First, so every response (errors included) carries X-Request-Id.
  app.use(requestContext(options.accessLog));
  app.use(cookieParser());
  app.useGlobalFilters(new ErrorFilter());

  const express = app.getHttpAdapter().getInstance() as {
    disable: (setting: string) => void;
    set: (setting: string, value: unknown) => void;
  };
  // Don't advertise the framework.
  express.disable('x-powered-by');
  // Behind a reverse proxy, req.ip must be the client address for rate
  // limiting and the audit trail to mean anything. See trustProxySetting.
  express.set('trust proxy', trustProxySetting(process.env.TRUST_PROXY));

  // The API serves JSON (and CSV exports), never HTML, so these headers cost
  // nothing and close off sniffing, framing and referrer leaks. Written by
  // hand rather than adding helmet: four headers don't justify a dependency.
  app.use((_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
    res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
    next();
  });

  // Cookies only travel cross-origin with an explicit allowlist plus
  // credentials; a wildcard origin would silently disable them.
  app.enableCors({
    origin: [
      process.env.STOREFRONT_URL ?? 'http://localhost:3000',
      process.env.ADMIN_URL ?? 'http://localhost:3001',
    ],
    credentials: true,
  });
}
