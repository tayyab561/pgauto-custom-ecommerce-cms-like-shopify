import type { Request } from 'express';
import type { Actor } from '@pgautohub/shared';

export interface AuthenticatedRequest extends Request {
  actor?: Actor;
  sessionToken?: string;
}

export function requestContext(req: Request): { ip?: string; userAgent?: string } {
  return {
    ip: req.ip,
    userAgent: req.get('user-agent') ?? undefined,
  };
}
