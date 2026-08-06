import type { CookieOptions, Response } from 'express';
import { SESSION_COOKIE, type SessionAudience } from './session.service';

function baseOptions(maxAgeSeconds: number): CookieOptions {
  return {
    httpOnly: true,
    sameSite: 'lax',
    secure: process.env.NODE_ENV === 'production',
    path: '/',
    maxAge: maxAgeSeconds * 1000,
  };
}

export function setSessionCookie(
  res: Response,
  audience: SessionAudience,
  token: string,
  ttlSeconds: number,
): void {
  res.cookie(SESSION_COOKIE[audience], token, baseOptions(ttlSeconds));
}

export function clearSessionCookie(res: Response, audience: SessionAudience): void {
  res.clearCookie(SESSION_COOKIE[audience], { ...baseOptions(0), maxAge: undefined });
}
