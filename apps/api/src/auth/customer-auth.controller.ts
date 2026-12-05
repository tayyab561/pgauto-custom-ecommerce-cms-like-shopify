import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Request, Response } from 'express';
import {
  customerLoginSchema,
  customerRegisterSchema,
  passwordResetConfirmSchema,
  passwordResetRequestSchema,
  verifyEmailSchema,
  type CustomerActor,
  type CustomerLoginInput,
  type CustomerRegisterInput,
  type PasswordResetConfirmInput,
  type PasswordResetRequestInput,
  type VerifyEmailInput,
} from '@pgautohub/shared';
import { ZodBody } from '../common/zod-body.pipe';
import { CustomerAuthService } from './customer-auth.service';
import { SessionService } from './session.service';
import { CustomerSessionGuard } from './guards/customer-session.guard';
import { RateLimitGuard } from './guards/rate-limit.guard';
import { CurrentActor, RateLimit, SessionToken } from './decorators';
import { requestContext } from './auth.types';
import { clearSessionCookie, setSessionCookie } from './cookies';

@Controller('auth/customer')
@UseGuards(RateLimitGuard)
export class CustomerAuthController {
  constructor(
    private readonly auth: CustomerAuthService,
    private readonly sessions: SessionService,
  ) {}

  @Post('register')
  @HttpCode(HttpStatus.CREATED)
  @RateLimit({ scope: 'customer-register', limit: 5, windowSeconds: 3600 })
  async register(
    @Body(new ZodBody(customerRegisterSchema)) body: CustomerRegisterInput,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { sessionToken, customer } = await this.auth.register(body, requestContext(req));
    setSessionCookie(res, 'customer', sessionToken, this.sessions.ttlSeconds('customer'));
    return { customer };
  }

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @RateLimit({ scope: 'customer-login', limit: 10, windowSeconds: 300, byEmail: true })
  async login(
    @Body(new ZodBody(customerLoginSchema)) body: CustomerLoginInput,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const { sessionToken, customer } = await this.auth.login(body, requestContext(req));
    setSessionCookie(res, 'customer', sessionToken, this.sessions.ttlSeconds('customer'));
    return { customer };
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(CustomerSessionGuard)
  async logout(
    @CurrentActor() actor: CustomerActor,
    @SessionToken() token: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.auth.logout(actor, token);
    clearSessionCookie(res, 'customer');
  }

  @Get('me')
  @UseGuards(CustomerSessionGuard)
  me(@CurrentActor() actor: CustomerActor) {
    return { id: actor.id, email: actor.email };
  }

  /** Always 202, account or not: the answer must not reveal who has one. */
  @Post('password-reset/request')
  @HttpCode(HttpStatus.ACCEPTED)
  @RateLimit({ scope: 'customer-password-reset', limit: 5, windowSeconds: 3600, byEmail: true })
  async requestPasswordReset(
    @Body(new ZodBody(passwordResetRequestSchema)) body: PasswordResetRequestInput,
  ) {
    await this.auth.requestPasswordReset(body.email);
    return { accepted: true };
  }

  @Post('password-reset/confirm')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RateLimit({ scope: 'customer-password-reset-confirm', limit: 10, windowSeconds: 3600 })
  async confirmPasswordReset(
    @Body(new ZodBody(passwordResetConfirmSchema)) body: PasswordResetConfirmInput,
    @Req() req: Request,
  ): Promise<void> {
    await this.auth.confirmPasswordReset(body.token, body.newPassword, requestContext(req));
  }

  @Post('verify-email')
  @HttpCode(HttpStatus.NO_CONTENT)
  @RateLimit({ scope: 'customer-verify-email', limit: 20, windowSeconds: 3600 })
  async verifyEmail(
    @Body(new ZodBody(verifyEmailSchema)) body: VerifyEmailInput,
    @Req() req: Request,
  ): Promise<void> {
    await this.auth.verifyEmail(body.token, requestContext(req));
  }

  @Post('verify-email/resend')
  @HttpCode(HttpStatus.ACCEPTED)
  @UseGuards(CustomerSessionGuard)
  @RateLimit({ scope: 'customer-verify-resend', limit: 3, windowSeconds: 3600 })
  resendVerification(@CurrentActor() actor: CustomerActor) {
    return this.auth.resendVerification(actor);
  }
}
