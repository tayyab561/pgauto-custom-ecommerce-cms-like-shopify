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

@Injectable()
export class CustomerSessionGuard implements CanActivate {
  constructor(
    private readonly sessions: SessionService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<AuthenticatedRequest>();
    const token = request.cookies?.[SESSION_COOKIE.customer] as string | undefined;
    if (!token) throw new UnauthorizedException('Not signed in');

    const session = await this.sessions.read('customer', token);
    if (!session) throw new UnauthorizedException('Session expired');

    const customer = await this.prisma.customer.findUnique({ where: { id: session.userId } });
    if (!customer || customer.deletedAt !== null) {
      await this.sessions.destroy('customer', token);
      throw new UnauthorizedException('Session expired');
    }

    const ctx = requestContext(request);
    request.actor = {
      type: 'CUSTOMER',
      id: customer.id,
      email: customer.email,
      ip: ctx.ip,
      userAgent: ctx.userAgent,
    };
    request.sessionToken = token;
    return true;
  }
}
