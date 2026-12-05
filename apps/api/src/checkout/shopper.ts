import {
  type CanActivate,
  type ExecutionContext,
  Injectable,
  createParamDecorator,
} from '@nestjs/common';
import type { CookieOptions, Request, Response } from 'express';
import type { CustomerActor } from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { SESSION_COOKIE, SessionService } from '../auth/session.service';
import { requestContext } from '../auth/auth.types';

/**
 * Who is shopping: a signed-in customer, a guest holding a cart token, or
 * both (a guest who just signed in — their guest cart is merged).
 *
 * The cart token is a bearer secret for a GUEST cart only. A customer's cart
 * is found by their session, never by token, so a leaked or guessed token
 * can't open a signed-in customer's cart.
 */
export interface Shopper {
  customer: CustomerActor | null;
  cartToken: string | null;
  ip?: string;
  userAgent?: string;
}

export const CART_COOKIE = 'pgah_cart';
const CART_COOKIE_DAYS = 30;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{32,64}$/;

interface ShopperRequest extends Request {
  shopper?: Shopper;
}

/**
 * Resolves the optional customer session and the guest cart cookie. Never
 * rejects: a missing or expired session simply means "guest". Customer
 * lookup mirrors CustomerSessionGuard (a deleted customer is a guest).
 */
@Injectable()
export class ShopperGuard implements CanActivate {
  constructor(
    private readonly sessions: SessionService,
    private readonly prisma: PrismaService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<ShopperRequest>();
    const ctx = requestContext(request);
    let customer: CustomerActor | null = null;

    const sessionToken = request.cookies?.[SESSION_COOKIE.customer] as string | undefined;
    if (sessionToken) {
      const session = await this.sessions.read('customer', sessionToken);
      if (session) {
        const row = await this.prisma.customer.findUnique({ where: { id: session.userId } });
        if (row && row.deletedAt === null) {
          customer = { type: 'CUSTOMER', id: row.id, email: row.email, ...ctx };
        }
      }
    }

    const raw = request.cookies?.[CART_COOKIE] as string | undefined;
    request.shopper = {
      customer,
      // A malformed token is ignored rather than looked up.
      cartToken: raw && TOKEN_PATTERN.test(raw) ? raw : null,
      ...ctx,
    };
    return true;
  }
}

export const CurrentShopper = createParamDecorator((_data: unknown, ctx: ExecutionContext) => {
  const request = ctx.switchToHttp().getRequest<ShopperRequest>();
  if (!request.shopper) throw new Error('CurrentShopper used on a route without ShopperGuard');
  return request.shopper;
});

function cookieOptions(maxAgeMs: number | undefined): CookieOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: maxAgeMs,
  };
}

/** Sets or clears the guest cart cookie, as the service decided. */
export function applyCartCookie(res: Response, token: string | null | undefined): void {
  if (token === undefined) return;
  if (token === null) res.clearCookie(CART_COOKIE, cookieOptions(undefined));
  else res.cookie(CART_COOKIE, token, cookieOptions(CART_COOKIE_DAYS * 86_400_000));
}
