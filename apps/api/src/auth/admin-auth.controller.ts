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
  adminLoginSchema,
  adminTotpChallengeSchema,
  changePasswordSchema,
  disableTotpSchema,
  enableTotpSchema,
  type AdminActor,
} from '@pgautohub/shared';
import { ZodBody } from '../common/zod-body.pipe';
import { AdminAuthService } from './admin-auth.service';
import { SessionService } from './session.service';
import { AdminSessionGuard } from './guards/admin-session.guard';
import { RateLimitGuard } from './guards/rate-limit.guard';
import { CurrentActor, RateLimit, SessionToken } from './decorators';
import { requestContext } from './auth.types';
import { clearSessionCookie, setSessionCookie } from './cookies';

@Controller('auth/admin')
@UseGuards(RateLimitGuard)
export class AdminAuthController {
  constructor(
    private readonly auth: AdminAuthService,
    private readonly sessions: SessionService,
  ) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  @RateLimit({ scope: 'admin-login', limit: 5, windowSeconds: 300, byEmail: true })
  async login(
    @Body(new ZodBody(adminLoginSchema)) body: { email: string; password: string },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.auth.login(body.email, body.password, requestContext(req));

    if (result.status === 'totp_required') {
      return { status: result.status, challengeToken: result.challengeToken };
    }

    setSessionCookie(res, 'admin', result.sessionToken!, this.sessions.ttlSeconds('admin'));
    return { status: result.status, user: result.user };
  }

  @Post('login/totp')
  @HttpCode(HttpStatus.OK)
  @RateLimit({ scope: 'admin-totp', limit: 10, windowSeconds: 300 })
  async loginTotp(
    @Body(new ZodBody(adminTotpChallengeSchema)) body: { challengeToken: string; code: string },
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.auth.completeTotpChallenge(
      body.challengeToken,
      body.code,
      requestContext(req),
    );
    setSessionCookie(res, 'admin', result.sessionToken!, this.sessions.ttlSeconds('admin'));
    return { status: result.status, user: result.user };
  }

  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(AdminSessionGuard)
  async logout(
    @CurrentActor() actor: AdminActor,
    @SessionToken() token: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.auth.logout(actor, token);
    clearSessionCookie(res, 'admin');
  }

  @Get('me')
  @UseGuards(AdminSessionGuard)
  me(@CurrentActor() actor: AdminActor) {
    return { id: actor.id, email: actor.email, role: actor.role };
  }

  @Post('password')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(AdminSessionGuard)
  @RateLimit({ scope: 'admin-password', limit: 5, windowSeconds: 900 })
  async changePassword(
    @CurrentActor() actor: AdminActor,
    @Body(new ZodBody(changePasswordSchema))
    body: { currentPassword: string; newPassword: string },
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.auth.changePassword(actor, body.currentPassword, body.newPassword);
    // Every session died, including this one.
    clearSessionCookie(res, 'admin');
  }

  @Post('totp/setup')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AdminSessionGuard)
  async setupTotp(@CurrentActor() actor: AdminActor) {
    return this.auth.beginTotpEnrolment(actor);
  }

  @Post('totp/enable')
  @HttpCode(HttpStatus.OK)
  @UseGuards(AdminSessionGuard)
  @RateLimit({ scope: 'admin-totp-enable', limit: 10, windowSeconds: 300 })
  async enableTotp(
    @CurrentActor() actor: AdminActor,
    @Body(new ZodBody(enableTotpSchema)) body: { code: string },
  ) {
    return this.auth.confirmTotpEnrolment(actor, body.code);
  }

  @Post('totp/disable')
  @HttpCode(HttpStatus.NO_CONTENT)
  @UseGuards(AdminSessionGuard)
  @RateLimit({ scope: 'admin-totp-disable', limit: 5, windowSeconds: 900 })
  async disableTotp(
    @CurrentActor() actor: AdminActor,
    @Body(new ZodBody(disableTotpSchema)) body: { currentPassword: string; code: string },
    @Res({ passthrough: true }) res: Response,
  ): Promise<void> {
    await this.auth.disableTotp(actor, body);
    // Every session was revoked, including this one.
    clearSessionCookie(res, 'admin');
  }
}
