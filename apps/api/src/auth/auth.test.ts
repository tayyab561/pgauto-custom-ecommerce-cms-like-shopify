import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { generateTotp } from '@pgautohub/shared';
import {
  createAdmin,
  createHarness,
  http,
  loginAdmin,
  resetTestRedis,
  uniqueEmail,
  TEST_PASSWORD,
  type Harness,
} from '../../test/harness';
import { SessionService } from './session.service';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});

beforeEach(async () => {
  // Rate-limit counters are keyed by IP, and every supertest request shares
  // one; without this, earlier tests would exhaust later ones' budgets.
  await resetTestRedis(h.redis);
});

afterAll(async () => {
  await h.close();
});

describe('admin login', () => {
  it('sets an httpOnly session cookie on success', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');

    const response = await http(h.app)
      .post('/api/v1/auth/admin/login')
      .send({ email: admin.email, password: TEST_PASSWORD })
      .expect(200);

    const cookies = response.headers['set-cookie'] as unknown as string[];
    const session = cookies.find((c) => c.startsWith('pgah_admin='))!;

    expect(session).toContain('HttpOnly');
    expect(session).toContain('SameSite=Lax');
    expect(response.body.user.role).toBe('ADMIN');
    expect(response.body.user).not.toHaveProperty('passwordHash');
  });

  it('rejects a wrong password', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');
    await http(h.app)
      .post('/api/v1/auth/admin/login')
      .send({ email: admin.email, password: 'wrong-password-here' })
      .expect(401);
  });

  it('gives the same answer for an unknown account as for a wrong password', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');

    const unknown = await http(h.app)
      .post('/api/v1/auth/admin/login')
      .send({ email: uniqueEmail('nobody'), password: 'some-password-here' })
      .expect(401);

    const wrong = await http(h.app)
      .post('/api/v1/auth/admin/login')
      .send({ email: admin.email, password: 'some-password-here' })
      .expect(401);

    // No user enumeration through differing messages.
    expect(unknown.body.message).toBe(wrong.body.message);
  });

  it('refuses a deactivated account without saying so', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');
    await h.prisma.adminUser.update({ where: { id: admin.id }, data: { isActive: false } });

    const response = await http(h.app)
      .post('/api/v1/auth/admin/login')
      .send({ email: admin.email, password: TEST_PASSWORD })
      .expect(401);

    expect(response.body.message).toBe('Invalid email or password');
  });

  it('rejects a malformed body at the boundary', async () => {
    await http(h.app)
      .post('/api/v1/auth/admin/login')
      .send({ email: 'not-an-email', password: '' })
      .expect(400);
  });

  it('records the login in the audit trail with an IP', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');
    await loginAdmin(h.app, admin.email);

    const entry = await h.prisma.auditLog.findFirst({
      where: { action: 'admin.logged_in', subjectId: admin.id },
    });

    expect(entry).not.toBeNull();
    expect(entry!.actorEmail).toBe(admin.email);
    // An audit trail without the source address is far less useful during an
    // incident, and it is easy to drop by not threading request context.
    expect(entry!.ip).toBeTruthy();
  });
});

describe('sessions', () => {
  it('authorises /me and stops after logout', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');
    const cookie = await loginAdmin(h.app, admin.email);

    await http(h.app).get('/api/v1/auth/admin/me').set('Cookie', cookie).expect(200);
    await http(h.app).post('/api/v1/auth/admin/logout').set('Cookie', cookie).expect(204);
    await http(h.app).get('/api/v1/auth/admin/me').set('Cookie', cookie).expect(401);
  });

  it('rejects a forged token', async () => {
    await http(h.app)
      .get('/api/v1/auth/admin/me')
      .set('Cookie', 'pgah_admin=not-a-real-session-token')
      .expect(401);
  });

  it('requires a session at all', async () => {
    await http(h.app).get('/api/v1/auth/admin/me').expect(401);
  });

  it('ends every session the moment an account is deactivated', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');
    const cookie = await loginAdmin(h.app, admin.email);
    await http(h.app).get('/api/v1/auth/admin/me').set('Cookie', cookie).expect(200);

    const owner = await createAdmin(h.prisma, 'OWNER');
    const ownerCookie = await loginAdmin(h.app, owner.email);
    await http(h.app)
      .patch(`/api/v1/admin-users/${admin.id}/active`)
      .set('Cookie', ownerCookie)
      .send({ isActive: false })
      .expect(200);

    // This is the property ADR 0003 chose sessions over JWTs to get.
    await http(h.app).get('/api/v1/auth/admin/me').set('Cookie', cookie).expect(401);
  });

  it('revokes all sessions on password change', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');
    const first = await loginAdmin(h.app, admin.email);
    const second = await loginAdmin(h.app, admin.email);

    await http(h.app)
      .post('/api/v1/auth/admin/password')
      .set('Cookie', first)
      .send({ currentPassword: TEST_PASSWORD, newPassword: 'a-brand-new-password' })
      .expect(204);

    await http(h.app).get('/api/v1/auth/admin/me').set('Cookie', first).expect(401);
    await http(h.app).get('/api/v1/auth/admin/me').set('Cookie', second).expect(401);

    await loginAdmin(h.app, admin.email, 'a-brand-new-password');
  });

  it('stores no raw session token in Redis', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');
    const cookie = await loginAdmin(h.app, admin.email);
    const rawToken = cookie.replace('pgah_admin=', '');

    const keys = await h.redis.client.keys('session:admin:*');
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.some((key) => key.includes(rawToken))).toBe(false);
  });
});

describe('audience separation', () => {
  it('refuses a customer session on an admin route', async () => {
    const email = uniqueEmail('shopper');
    const registration = await http(h.app)
      .post('/api/v1/auth/customer/register')
      .send({ email, password: TEST_PASSWORD })
      .expect(201);

    const cookies = registration.headers['set-cookie'] as unknown as string[];
    const customerCookie = cookies.find((c) => c.startsWith('pgah_customer='))!.split(';')[0]!;

    await http(h.app).get('/api/v1/auth/customer/me').set('Cookie', customerCookie).expect(200);

    // The admin guard reads a different cookie entirely.
    await http(h.app).get('/api/v1/auth/admin/me').set('Cookie', customerCookie).expect(401);
    await http(h.app).get('/api/v1/admin-users').set('Cookie', customerCookie).expect(401);
  });

  it('refuses a customer token presented under the admin cookie name', async () => {
    const sessions = h.app.get(SessionService);
    const customer = await h.prisma.customer.create({
      data: { email: uniqueEmail('shopper'), passwordHash: 'x' },
    });
    const token = await sessions.create('customer', customer.id);

    // Same token, renamed cookie: namespacing must still refuse it.
    await http(h.app).get('/api/v1/auth/admin/me').set('Cookie', `pgah_admin=${token}`).expect(401);
  });

  it('refuses an admin session on a customer route', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');
    const cookie = await loginAdmin(h.app, admin.email);
    const token = cookie.replace('pgah_admin=', '');

    await http(h.app)
      .get('/api/v1/auth/customer/me')
      .set('Cookie', `pgah_customer=${token}`)
      .expect(401);
  });
});

/**
 * The code for the *next* 30-second step. verifyTotp accepts ±1 step, and a
 * code can only be used once, so a login right after enrolment needs a
 * different code from the one that confirmed enrolment.
 */
function nextTotp(secret: string): string {
  return generateTotp(secret, { timestamp: Math.floor(Date.now() / 1000) + 30 });
}

describe('TOTP two-factor', () => {
  it('requires a code at login once enabled, and issues recovery codes', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');
    const cookie = await loginAdmin(h.app, admin.email);

    const setup = await http(h.app)
      .post('/api/v1/auth/admin/totp/setup')
      .set('Cookie', cookie)
      .expect(200);

    const secret = setup.body.secret as string;
    expect(setup.body.uri).toContain('otpauth://totp/');

    const enable = await http(h.app)
      .post('/api/v1/auth/admin/totp/enable')
      .set('Cookie', cookie)
      .send({ code: generateTotp(secret) })
      .expect(200);

    const recoveryCodes = enable.body.recoveryCodes as string[];
    expect(recoveryCodes).toHaveLength(10);

    // Password alone no longer completes a login.
    const login = await http(h.app)
      .post('/api/v1/auth/admin/login')
      .send({ email: admin.email, password: TEST_PASSWORD })
      .expect(200);

    expect(login.body.status).toBe('totp_required');
    expect(login.headers['set-cookie']).toBeUndefined();

    const challengeToken = login.body.challengeToken as string;
    const completed = await http(h.app)
      .post('/api/v1/auth/admin/login/totp')
      .send({ challengeToken, code: nextTotp(secret) })
      .expect(200);

    expect(completed.body.status).toBe('authenticated');
  });

  it('rejects a wrong code and a reused challenge', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');
    const cookie = await loginAdmin(h.app, admin.email);
    const setup = await http(h.app)
      .post('/api/v1/auth/admin/totp/setup')
      .set('Cookie', cookie)
      .expect(200);
    const secret = setup.body.secret as string;
    await http(h.app)
      .post('/api/v1/auth/admin/totp/enable')
      .set('Cookie', cookie)
      .send({ code: generateTotp(secret) })
      .expect(200);

    const login = await http(h.app)
      .post('/api/v1/auth/admin/login')
      .send({ email: admin.email, password: TEST_PASSWORD })
      .expect(200);
    const challengeToken = login.body.challengeToken as string;

    await http(h.app)
      .post('/api/v1/auth/admin/login/totp')
      .send({ challengeToken, code: '000000' })
      .expect(401);

    await http(h.app)
      .post('/api/v1/auth/admin/login/totp')
      .send({ challengeToken, code: nextTotp(secret) })
      .expect(200);

    // A challenge is single-use.
    await http(h.app)
      .post('/api/v1/auth/admin/login/totp')
      .send({ challengeToken, code: nextTotp(secret) })
      .expect(401);
  });

  it('accepts a recovery code exactly once', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');
    const cookie = await loginAdmin(h.app, admin.email);
    const setup = await http(h.app)
      .post('/api/v1/auth/admin/totp/setup')
      .set('Cookie', cookie)
      .expect(200);
    const secret = setup.body.secret as string;
    const enable = await http(h.app)
      .post('/api/v1/auth/admin/totp/enable')
      .set('Cookie', cookie)
      .send({ code: generateTotp(secret) })
      .expect(200);
    const [recoveryCode] = enable.body.recoveryCodes as string[];

    const first = await http(h.app)
      .post('/api/v1/auth/admin/login')
      .send({ email: admin.email, password: TEST_PASSWORD })
      .expect(200);
    await http(h.app)
      .post('/api/v1/auth/admin/login/totp')
      .send({ challengeToken: first.body.challengeToken, code: recoveryCode })
      .expect(200);

    const second = await http(h.app)
      .post('/api/v1/auth/admin/login')
      .send({ email: admin.email, password: TEST_PASSWORD })
      .expect(200);
    await http(h.app)
      .post('/api/v1/auth/admin/login/totp')
      .send({ challengeToken: second.body.challengeToken, code: recoveryCode })
      .expect(401);
  });

  it('stores recovery codes hashed', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');
    const cookie = await loginAdmin(h.app, admin.email);
    const setup = await http(h.app)
      .post('/api/v1/auth/admin/totp/setup')
      .set('Cookie', cookie)
      .expect(200);
    const enable = await http(h.app)
      .post('/api/v1/auth/admin/totp/enable')
      .set('Cookie', cookie)
      .send({ code: generateTotp(setup.body.secret as string) })
      .expect(200);

    const stored = await h.prisma.adminRecoveryCode.findMany({ where: { adminUserId: admin.id } });
    const plaintext = enable.body.recoveryCodes as string[];
    for (const row of stored) expect(plaintext).not.toContain(row.codeHash);
  });
});

describe('rate limiting', () => {
  it('blocks repeated failed logins with 429', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');

    for (let attempt = 0; attempt < 5; attempt++) {
      await http(h.app)
        .post('/api/v1/auth/admin/login')
        .send({ email: admin.email, password: 'wrong-password-here' })
        .expect(401);
    }

    const blocked = await http(h.app)
      .post('/api/v1/auth/admin/login')
      .send({ email: admin.email, password: 'wrong-password-here' })
      .expect(429);

    expect(blocked.body.retryAfter).toBeGreaterThan(0);
  });

  it('blocks the correct password too once the limit is hit', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');

    for (let attempt = 0; attempt < 5; attempt++) {
      await http(h.app)
        .post('/api/v1/auth/admin/login')
        .send({ email: admin.email, password: 'wrong-password-here' })
        .expect(401);
    }

    // Otherwise the limiter would be trivially bypassable by guessing correctly.
    await http(h.app)
      .post('/api/v1/auth/admin/login')
      .send({ email: admin.email, password: TEST_PASSWORD })
      .expect(429);
  });

  it('stores no plaintext email in rate-limit keys', async () => {
    const admin = await createAdmin(h.prisma, 'ADMIN');
    await http(h.app)
      .post('/api/v1/auth/admin/login')
      .send({ email: admin.email, password: 'wrong-password-here' })
      .expect(401);

    const keys = await h.redis.client.keys('ratelimit:admin-login:*');
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.some((key) => key.includes(admin.email))).toBe(false);
  });
});

describe('customer authentication', () => {
  it('registers, logs out, and logs back in', async () => {
    const email = uniqueEmail('shopper');

    await http(h.app)
      .post('/api/v1/auth/customer/register')
      .send({ email, password: TEST_PASSWORD })
      .expect(201);

    const login = await http(h.app)
      .post('/api/v1/auth/customer/login')
      .send({ email, password: TEST_PASSWORD })
      .expect(200);

    const cookie = (login.headers['set-cookie'] as unknown as string[])
      .find((c) => c.startsWith('pgah_customer='))!
      .split(';')[0]!;

    await http(h.app).get('/api/v1/auth/customer/me').set('Cookie', cookie).expect(200);
    await http(h.app).post('/api/v1/auth/customer/logout').set('Cookie', cookie).expect(204);
    await http(h.app).get('/api/v1/auth/customer/me').set('Cookie', cookie).expect(401);
  });

  it('refuses a duplicate registration', async () => {
    const email = uniqueEmail('shopper');
    await http(h.app)
      .post('/api/v1/auth/customer/register')
      .send({ email, password: TEST_PASSWORD })
      .expect(201);
    await http(h.app)
      .post('/api/v1/auth/customer/register')
      .send({ email, password: TEST_PASSWORD })
      .expect(409);
  });

  it('enforces the password policy', async () => {
    await http(h.app)
      .post('/api/v1/auth/customer/register')
      .send({ email: uniqueEmail('shopper'), password: 'short' })
      .expect(400);
  });

  it('refuses login for a soft-deleted customer', async () => {
    const email = uniqueEmail('shopper');
    await http(h.app)
      .post('/api/v1/auth/customer/register')
      .send({ email, password: TEST_PASSWORD })
      .expect(201);

    await h.prisma.customer.update({ where: { email }, data: { deletedAt: new Date() } });

    await http(h.app)
      .post('/api/v1/auth/customer/login')
      .send({ email, password: TEST_PASSWORD })
      .expect(401);
  });
});
