import {
  type CanActivate,
  type ExecutionContext,
  HttpException,
  HttpStatus,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { createHash } from 'node:crypto';
import { RedisService } from '../../common/redis.service';
import { RATE_LIMIT_KEY, type RateLimitOptions } from '../decorators';
import type { AuthenticatedRequest } from '../auth.types';

/**
 * Fixed-window rate limiting in Redis for auth endpoints.
 *
 * When `byEmail` is set the counter is keyed on IP *and* the submitted email
 * separately: limiting by IP alone lets a botnet spread a credential-stuffing
 * run across addresses, and limiting by email alone lets an attacker lock a
 * known user out of their own account.
 */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly redis: RedisService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const options = this.reflector.getAllAndOverride<RateLimitOptions | undefined>(RATE_LIMIT_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (!options) return true;

    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const buckets = [`ip:${request.ip ?? 'unknown'}`];

    if (options.byEmail) {
      const body = request.body as { email?: unknown } | undefined;
      if (typeof body?.email === 'string' && body.email.length > 0) {
        buckets.push(`email:${hash(body.email.toLowerCase())}`);
      }
    }

    for (const bucket of buckets) {
      const key = `ratelimit:${options.scope}:${bucket}`;
      const count = await this.redis.incrementWindow(key, options.windowSeconds);
      if (count > options.limit) {
        const retryAfter = Math.max(await this.redis.ttl(key), 1);
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            message: 'Too many attempts. Try again later.',
            retryAfter,
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
    }

    return true;
  }
}

// Emails are hashed so Redis keys never carry personal data in plaintext.
function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}
