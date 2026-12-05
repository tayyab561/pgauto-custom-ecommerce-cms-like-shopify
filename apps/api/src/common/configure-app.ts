import type { INestApplication } from '@nestjs/common';
import type { NextFunction, Request, Response } from 'express';
import cookieParser from 'cookie-parser';
import { ErrorFilter } from './error.filter';

/**
 * Everything about the HTTP app that is not a route. Shared by `main.ts` and
 * the test harness, so the suite exercises the same prefix, error mapping and
 * headers production serves — a filter registered only in main.ts would be
 * untested.
 */
export function configureApp(app: INestApplication): void {
  app.setGlobalPrefix('api/v1');
  app.use(cookieParser());
  app.useGlobalFilters(new ErrorFilter());

  const express = app.getHttpAdapter().getInstance() as {
    disable: (setting: string) => void;
    set: (setting: string, value: unknown) => void;
  };
  // Don't advertise the framework.
  express.disable('x-powered-by');
  // Behind a reverse proxy, req.ip must be the client address for rate
  // limiting and the audit trail to mean anything.
  express.set('trust proxy', 1);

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
