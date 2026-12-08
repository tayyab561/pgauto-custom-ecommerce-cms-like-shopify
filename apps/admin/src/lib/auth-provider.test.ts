import { describe, expect, it } from 'vitest';
import { createAuthProvider, safeRedirectPath } from './auth-provider';
import { fakeFetch } from './test-fetch';

const owner = { id: 'u1', email: 'owner@example.test', role: 'OWNER' };

describe('login', () => {
  it('signs in with a password and redirects to the requested page', async () => {
    const { fetcher, calls } = fakeFetch([{ status: 200, body: { status: 'ok', user: owner } }]);
    const { authProvider } = createAuthProvider(fetcher);
    const result = await authProvider.login({
      email: 'owner@example.test',
      password: 'pw',
      to: '/shipping-rates',
    });
    expect(result).toEqual({ success: true, redirectTo: '/shipping-rates' });
    expect(calls[0]).toMatchObject({
      url: '/api/v1/auth/admin/login',
      body: { email: 'owner@example.test', password: 'pw' },
    });
  });

  it('asks for a code when 2FA is on, then completes with the challenge', async () => {
    const { fetcher, calls } = fakeFetch([
      { status: 200, body: { status: 'totp_required', challengeToken: 'ch-1' } },
      { status: 200, body: { status: 'ok', user: owner } },
    ]);
    const { authProvider } = createAuthProvider(fetcher);
    const first = await authProvider.login({ email: 'owner@example.test', password: 'pw' });
    expect(first).toEqual({ success: false, totpRequired: true, challengeToken: 'ch-1' });

    const second = await authProvider.login({ challengeToken: 'ch-1', code: '123456' });
    expect(second).toEqual({ success: true, redirectTo: '/products' });
    expect(calls[1]).toMatchObject({
      url: '/api/v1/auth/admin/login/totp',
      body: { challengeToken: 'ch-1', code: '123456' },
    });
  });

  it('gives one message for a wrong password or unknown email', async () => {
    const { fetcher } = fakeFetch([{ status: 401, body: { message: 'Invalid credentials' } }]);
    const { authProvider } = createAuthProvider(fetcher);
    const result = await authProvider.login({ email: 'x@example.test', password: 'bad' });
    expect(result.success).toBe(false);
    expect(result.error?.message).toBe('Email or password is incorrect.');
  });

  it('passes the rate-limit message through', async () => {
    const { fetcher } = fakeFetch([{ status: 429, body: {} }]);
    const { authProvider } = createAuthProvider(fetcher);
    const result = await authProvider.login({ email: 'x@example.test', password: 'bad' });
    expect(result.error?.message).toMatch(/Too many attempts/);
  });
});

describe('session checks', () => {
  it('is authenticated when /me answers, and caches the identity', async () => {
    const { fetcher, calls } = fakeFetch([{ status: 200, body: owner }]);
    const { authProvider, accessControlProvider } = createAuthProvider(fetcher);
    expect(await authProvider.check()).toEqual({ authenticated: true });
    expect(await authProvider.getIdentity!()).toEqual(owner);
    expect(await accessControlProvider.can({ resource: 'shipping-rates', action: 'edit' })).toEqual(
      { can: true },
    );
    expect(calls).toHaveLength(1);
  });

  it('redirects to /login when the session is gone', async () => {
    const { fetcher } = fakeFetch([{ status: 401, body: {} }]);
    const { authProvider } = createAuthProvider(fetcher);
    expect(await authProvider.check()).toMatchObject({
      authenticated: false,
      redirectTo: '/login',
    });
  });

  it('refuses an identity with an unknown role (nothing is granted)', async () => {
    const { fetcher } = fakeFetch([{ status: 200, body: { ...owner, role: 'SUPERUSER' } }]);
    const { authProvider, accessControlProvider } = createAuthProvider(fetcher);
    expect((await authProvider.check()).authenticated).toBe(false);
    expect((await accessControlProvider.can({ resource: 'products', action: 'list' })).can).toBe(
      false,
    );
  });

  it('logs out on any 401 from the API and forgets the cached identity', async () => {
    const { fetcher, calls } = fakeFetch([
      { status: 200, body: { ...owner, role: 'STAFF' } },
      { status: 200, body: owner },
    ]);
    const { authProvider } = createAuthProvider(fetcher);
    await authProvider.getIdentity!();
    const { ApiError } = await import('./api');
    expect(await authProvider.onError(new ApiError(401, 'gone', null))).toEqual({
      logout: true,
      redirectTo: '/login',
    });
    expect(await authProvider.getIdentity!()).toEqual(owner);
    expect(calls).toHaveLength(2);
  });

  it('does not log out on a 403 (a role limit, not a dead session)', async () => {
    const { authProvider } = createAuthProvider(fakeFetch([]).fetcher);
    const { ApiError } = await import('./api');
    expect(await authProvider.onError(new ApiError(403, 'no', null))).toEqual({});
  });

  it('logout posts to the API and lands on /login even if the session already ended', async () => {
    const { fetcher, calls } = fakeFetch([{ status: 401, body: {} }]);
    const { authProvider } = createAuthProvider(fetcher);
    expect(await authProvider.logout({})).toEqual({ success: true, redirectTo: '/login' });
    expect(calls[0]).toMatchObject({ url: '/api/v1/auth/admin/logout', method: 'POST' });
  });

  it('getPermissions returns the role matrix row', async () => {
    const { fetcher } = fakeFetch([{ status: 200, body: { ...owner, role: 'FULFILLMENT' } }]);
    const { authProvider } = createAuthProvider(fetcher);
    expect(await authProvider.getPermissions!()).toEqual([
      'product:read',
      'inventory:read',
      'order:read',
      'order:fulfill',
    ]);
  });
});

describe('safeRedirectPath', () => {
  it('keeps same-origin paths', () => {
    expect(safeRedirectPath('/products/abc?tab=1')).toBe('/products/abc?tab=1');
  });

  it('refuses other origins and protocol-relative or backslash tricks', () => {
    for (const to of [
      'https://evil.example',
      '//evil.example',
      '/\\evil.example',
      'javascript:alert(1)',
      '',
      null,
      undefined,
    ]) {
      expect(safeRedirectPath(to)).toBe('/products');
    }
  });

  it('never redirects back to the login page', () => {
    expect(safeRedirectPath('/login?to=/x')).toBe('/products');
  });
});
