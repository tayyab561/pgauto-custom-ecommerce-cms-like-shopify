import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import { redactPath } from './logger';

export interface AccessLogEntry {
  requestId: string;
  method: string;
  /** Path only: no query string, order-status tokens redacted. */
  path: string;
  status: number;
  durationMs: number;
  ip: string;
}

export type AccessLogSink = (entry: AccessLogEntry) => void;

/** Caddy (or any proxy) may pass its own id; anything odd is replaced, never echoed. */
const INCOMING_ID = /^[A-Za-z0-9-]{8,64}$/;

/** The request's id, as set by `requestContext`. */
export function requestIdOf(req: Request): string | undefined {
  return (req as Request & { requestId?: string }).requestId;
}

/**
 * Gives every request an id (`X-Request-Id`, echoed in the response so a
 * customer or a Stripe dashboard entry can be matched to a log line) and,
 * when a sink is given, writes one access-log entry when the response ends.
 *
 * Health probes are not logged: Docker polls them every few seconds.
 */
export function requestContext(sink?: AccessLogSink) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const incoming = req.headers['x-request-id'];
    const requestId =
      typeof incoming === 'string' && INCOMING_ID.test(incoming) ? incoming : randomUUID();
    (req as Request & { requestId?: string }).requestId = requestId;
    res.setHeader('X-Request-Id', requestId);

    if (sink && !/\/health(\/|$)/.test(req.path)) {
      const started = process.hrtime.bigint();
      res.on('finish', () => {
        sink({
          requestId,
          method: req.method,
          path: redactPath(req.originalUrl ?? req.url),
          status: res.statusCode,
          durationMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
          ip: req.ip ?? 'unknown',
        });
      });
    }
    next();
  };
}
