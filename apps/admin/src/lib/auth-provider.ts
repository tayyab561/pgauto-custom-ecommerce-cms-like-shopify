import type { AccessControlProvider, AuthProvider } from '@refinedev/core';
import { ADMIN_ROLES, permissionsForRole, type AdminRole } from '@pgautohub/shared/browser';
import { ApiError, apiFetch } from './api';
import { canRole } from './access';

export interface AdminIdentity {
  id: string;
  email: string;
  role: AdminRole;
}

/** Login is two steps when 2FA is on: password, then a code for the challenge. */
export type LoginParams =
  { email: string; password: string } | { challengeToken: string; code: string };

type LoginResponse =
  { status: 'totp_required'; challengeToken: string } | { status: string; user: AdminIdentity };

export const HOME_PATH = '/products';
export const LOGIN_PATH = '/login';

/**
 * Only a same-origin path is honoured as a post-login destination, so a
 * crafted `/login?to=https://evil.example` link cannot bounce an admin away.
 */
export function safeRedirectPath(to: string | null | undefined): string {
  if (!to || !to.startsWith('/') || to.startsWith('//') || to.startsWith('/\\')) return HOME_PATH;
  if (to === LOGIN_PATH || to.startsWith(`${LOGIN_PATH}?`)) return HOME_PATH;
  return to;
}

function isRole(value: unknown): value is AdminRole {
  return typeof value === 'string' && (ADMIN_ROLES as readonly string[]).includes(value);
}

/**
 * Session state lives in the API's httpOnly cookie, never in JS: `check` and
 * `getIdentity` ask `GET /auth/admin/me`. The identity is cached for the
 * access-control checks below and cleared on logout or any 401.
 */
export function createAuthProvider(fetcher: typeof fetch = (...args) => fetch(...args)) {
  let identity: Promise<AdminIdentity | null> | null = null;

  const me = (): Promise<AdminIdentity | null> => {
    identity ??= apiFetch<AdminIdentity>('/auth/admin/me', {}, fetcher)
      .then((user) => (isRole(user.role) ? user : null))
      .catch((error: unknown) => {
        identity = null;
        if (error instanceof ApiError && error.statusCode === 401) return null;
        throw error;
      });
    return identity;
  };

  const authProvider: AuthProvider = {
    async login(params: LoginParams & { to?: string }) {
      identity = null;
      try {
        const response =
          'challengeToken' in params
            ? await apiFetch<LoginResponse>(
                '/auth/admin/login/totp',
                {
                  method: 'POST',
                  body: { challengeToken: params.challengeToken, code: params.code },
                },
                fetcher,
              )
            : await apiFetch<LoginResponse>(
                '/auth/admin/login',
                { method: 'POST', body: { email: params.email, password: params.password } },
                fetcher,
              );
        if (response.status === 'totp_required' && 'challengeToken' in response) {
          return { success: false, totpRequired: true, challengeToken: response.challengeToken };
        }
        return { success: true, redirectTo: safeRedirectPath(params.to) };
      } catch (error) {
        const failure =
          error instanceof ApiError ? error : new ApiError(0, 'Sign-in failed.', null);
        // A wrong password and an unknown email read the same (the API's 401).
        const message =
          failure.statusCode === 401
            ? 'challengeToken' in params
              ? 'That code is not valid, or the sign-in expired. Start again if it keeps failing.'
              : 'Email or password is incorrect.'
            : failure.message;
        return { success: false, error: { name: 'Sign-in failed', message } };
      }
    },

    async logout() {
      try {
        await apiFetch<void>('/auth/admin/logout', { method: 'POST' }, fetcher);
      } catch {
        // Already signed out (401) or offline: the cookie is gone or useless.
      }
      identity = null;
      return { success: true, redirectTo: LOGIN_PATH };
    },

    async check() {
      try {
        const user = await me();
        return user
          ? { authenticated: true }
          : { authenticated: false, redirectTo: LOGIN_PATH, logout: true };
      } catch (error) {
        return {
          authenticated: false,
          redirectTo: LOGIN_PATH,
          error: error instanceof Error ? error : new Error('Session check failed'),
        };
      }
    },

    async onError(error: unknown) {
      if (error instanceof ApiError && error.statusCode === 401) {
        identity = null;
        return { logout: true, redirectTo: LOGIN_PATH };
      }
      return {};
    },

    async getIdentity() {
      return me();
    },

    async getPermissions() {
      const user = await me();
      return user ? permissionsForRole(user.role) : [];
    },
  };

  const accessControlProvider: AccessControlProvider = {
    async can({ resource, action }) {
      const user = await me().catch(() => null);
      const can = canRole(user?.role, resource ?? '', action);
      return can ? { can } : { can, reason: 'Your role is not allowed to do that.' };
    },
  };

  return { authProvider, accessControlProvider };
}
