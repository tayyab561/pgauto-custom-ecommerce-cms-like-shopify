import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { PrismaService } from '../../common/prisma.service';
import { SESSION_COOKIE, SessionService } from '../session.service';
import type { AuthenticatedRequest } from '../auth.types';
import { requestContext } from '../auth.types';

/**
 * Resolves the admin session cookie into an actor.
 *
 * The admin row is loaded on every request rather than trusted from the
 * session payload. That costs one indexed primary-key lookup and buys instant
 * effect for role changes and deactivation — which is the entire reason ADR
 * 0003 chose sessions over JWTs.
 */
@Injectable()
export class AdminSessionGuard implements CanActivate {
  constructor(
    private readonly sessions: SessionService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = request.cookies?.[SESSION_COOKIE.admin] as string | undefined;
    if (!token) throw new UnauthorizedException('Not signed in');

    const session = await this.sessions.read('admin', token);
    if (!session) throw new UnauthorizedException('Session expired');

    const user = await this.prisma.adminUser.findUnique({ where: { id: session.userId } });
    if (!user || !user.isActive) {
      await this.sessions.destroy('admin', token);
      throw new UnauthorizedException('Session expired');
    }

    const ctx = requestContext(request);
    request.actor = {
      type: 'ADMIN',
      id: user.id,
      email: user.email,
      role: user.role,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    };
    request.sessionToken = token;
    return true;
  }
}
