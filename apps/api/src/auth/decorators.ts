import { SetMetadata, createParamDecorator, type ExecutionContext } from '@nestjs/common';
import type { Actor, Permission } from '@pgautohub/shared';
import type { AuthenticatedRequest } from './auth.types';

export const PERMISSIONS_KEY = 'required_permissions';

/**
 * Declares the permission a route needs. This is early rejection and living
 * documentation — the authoritative check still happens inside the service
 * (see AuthzService).
 */
export const RequirePermission = (...permissions: Permission[]) =>
  SetMetadata(PERMISSIONS_KEY, permissions);

export const RATE_LIMIT_KEY = 'rate_limit';

export interface RateLimitOptions {
  /** Namespace so two routes never share a counter. */
  scope: string;
  limit: number;
  windowSeconds: number;
  /** Also bucket by the submitted email, so one attacker cannot lock out everyone. */
  byEmail?: boolean;
}

export const RateLimit = (options: RateLimitOptions) => SetMetadata(RATE_LIMIT_KEY, options);

export const CurrentActor = createParamDecorator((_data: unknown, ctx: ExecutionContext): Actor => {
  const request = ctx.switchToHttp().getRequest<AuthenticatedRequest>();
  if (!request.actor) throw new Error('CurrentActor used on a route without a session guard');
  return request.actor;
});

export const SessionToken = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): string => {
    const request = ctx.switchToHttp().getRequest<AuthenticatedRequest>();
    return request.sessionToken ?? '';
  },
);
