import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { generateTotp, type AdminActor } from '@pgautohub/shared';
import {
  createAdmin,
  createHarness,
  http,
  loginAdmin,
  resetTestRedis,
  TEST_PASSWORD,
  type Harness,
} from '../../test/harness';
import { AdminUsersService } from './admin-users.service';
import { MAX_LIFETIME_SECONDS, SessionService } from './session.service';

/**
 * Hardening pass 1 — authentication. Each test pins a hole that existed after
 * M2: 2FA removable with a session alone, TOTP codes replayable, unlimited
 * guesses per challenge, "log out everywhere" missing long-lived sessions,
 * and an activation route that read "false" as true.
 */

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
});

beforeEach(async () => {
  await resetTestRedis(h.redis);
});

afterAll(async () => {
  await h.close();
});

const now = () => Math.floor(Date.now() / 1000);
/** Codes for distinct 30 s steps, each still inside verifyTotp's ±1 window. */
const codeAt = (secret: string, stepOffset: number) =>
  generateTotp(secret, { timestamp: now() + stepOffset * 30 });

async function adminWithTotp(): Promise<{
  id: string;
  email: string;
  cookie: string;
  secret: string;
}> {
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
    .send({ code: codeAt(secret, -1) })
    .expect(200);
  return { ...admin, cookie, secret };
}

async function challengeFor(email: string): Promise<string> {
  const login = await http(h.app)
    .post('/api/v1/auth/admin/login')
    .send({ email, password: TEST_PASSWORD })
    .expect(200);
  return login.body.challengeToken as string;
}

describe('2FA cannot be stripped with a session alone', () => {
  it('refuses to re-enrol while 2FA is on (which used to switch it off)', async () => {
    const admin = await adminWithTotp();
    await http(h.app).post('/api/v1/auth/admin/totp/setup').set('Cookie', admin.cookie).expect(409);

    const row = await h.prisma.adminUser.findUniqueOrThrow({ where: { id: admin.id } });
    expect(row.totpEnabledAt).not.toBeNull();
  });

  it('requires the password and a code to disable', async () => {
    const admin = await adminWithTotp();

    await http(h.app)
      .post('/api/v1/auth/admin/totp/disable')
      .set('Cookie', admin.cookie)
      .expect(400);
    await http(h.app)
      .post('/api/v1/auth/admin/totp/disable')
      .set('Cookie', admin.cookie)
      .send({ currentPassword: 'not-the-password', code: codeAt(admin.secret, 0) })
      .expect(401);
    await http(h.app)
      .post('/api/v1/auth/admin/totp/disable')
      .set('Cookie', admin.cookie)
      .send({ currentPassword: TEST_PASSWORD, code: '123456' })
      .expect(401);

    const stillOn = await h.prisma.adminUser.findUniqueOrThrow({ where: { id: admin.id } });
    expect(stillOn.totpEnabledAt).not.toBeNull();

    await http(h.app)
      .post('/api/v1/auth/admin/totp/disable')
      .set('Cookie', admin.cookie)
      .send({ currentPassword: TEST_PASSWORD, code: codeAt(admin.secret, 1) })
      .expect(204);

    const off = await h.prisma.adminUser.findUniqueOrThrow({ where: { id: admin.id } });
    expect(off.totpEnabledAt).toBeNull();
    // Disabling revoked every session, this one included.
    await http(h.app).get('/api/v1/auth/admin/me').set('Cookie', admin.cookie).expect(401);
  });
});

describe('TOTP codes and challenges', () => {
  it('accepts each code once', async () => {
    const admin = await adminWithTotp();
    const code = codeAt(admin.secret, 0);

    await http(h.app)
      .post('/api/v1/auth/admin/login/totp')
      .send({ challengeToken: await challengeFor(admin.email), code })
      .expect(200);

    // Same code, fresh challenge: a captured code is worthless once used.
    await http(h.app)
      .post('/api/v1/auth/admin/login/totp')
      .send({ challengeToken: await challengeFor(admin.email), code })
      .expect(401);
  });

  it('burns a challenge after five wrong codes, even if the sixth is right', async () => {
    const admin = await adminWithTotp();
    const challengeToken = await challengeFor(admin.email);

    for (let i = 0; i < 5; i++) {
      await http(h.app)
        .post('/api/v1/auth/admin/login/totp')
        .send({ challengeToken, code: '000000' })
        .expect(401);
    }
    const last = await http(h.app)
      .post('/api/v1/auth/admin/login/totp')
      .send({ challengeToken, code: codeAt(admin.secret, 0) })
      .expect(401);
    expect(last.headers['set-cookie']).toBeUndefined();
  });
});

describe('sessions', () => {
  it('"log out everywhere" still finds a session kept alive past the first TTL', async () => {
    const sessions = h.app.get(SessionService);
    const admin = await createAdmin(h.prisma, 'ADMIN');
    const token = await sessions.create('admin', admin.id);
    const indexKey = `sessions:admin:${admin.id}`;

    // Simulate the index being about to lapse while the session is in use.
    await h.redis.client.expire(indexKey, 1);
    expect(await sessions.read('admin', token)).not.toBeNull();
    expect(await h.redis.client.ttl(indexKey)).toBeGreaterThan(60);

    expect(await sessions.destroyAllForUser('admin', admin.id)).toBe(1);
    expect(await sessions.read('admin', token)).toBeNull();
  });

  it('ends a session at its absolute lifetime however active it is', async () => {
    const sessions = h.app.get(SessionService);
    const admin = await createAdmin(h.prisma, 'ADMIN');
    const token = await sessions.create('admin', admin.id);
    const key = `session:admin:${createHash('sha256').update(token).digest('hex')}`;

    const record = JSON.parse((await h.redis.client.get(key))!) as { createdAt: string };
    record.createdAt = new Date(
      Date.now() - (MAX_LIFETIME_SECONDS.admin + 60) * 1000,
    ).toISOString();
    await h.redis.client.set(key, JSON.stringify(record), 'EX', 3600);

    expect(await sessions.read('admin', token)).toBeNull();
    expect(await h.redis.client.exists(key)).toBe(0);
  });
});

describe('admin activation', () => {
  it('refuses a non-boolean isActive instead of reading "false" as true', async () => {
    const owner = await createAdmin(h.prisma, 'OWNER');
    const target = await createAdmin(h.prisma, 'STAFF');
    await h.prisma.adminUser.update({ where: { id: target.id }, data: { isActive: false } });
    const cookie = await loginAdmin(h.app, owner.email);

    await http(h.app)
      .patch(`/api/v1/admin-users/${target.id}/active`)
      .set('Cookie', cookie)
      .send({ isActive: 'false' })
      .expect(400);
    const row = await h.prisma.adminUser.findUniqueOrThrow({ where: { id: target.id } });
    expect(row.isActive).toBe(false);
  });

  it('refuses to let an owner deactivate themselves', async () => {
    const owner = await createAdmin(h.prisma, 'OWNER');
    const cookie = await loginAdmin(h.app, owner.email);
    await http(h.app)
      .patch(`/api/v1/admin-users/${owner.id}/active`)
      .set('Cookie', cookie)
      .send({ isActive: false })
      .expect(400);
  });

  it('never leaves the store without an active owner, even under a race', async () => {
    // The test database accumulates owners from earlier runs; retire them so
    // these two are the only active owners. (Test database only.)
    const a = await createAdmin(h.prisma, 'OWNER');
    const b = await createAdmin(h.prisma, 'OWNER');
    await h.prisma.adminUser.updateMany({
      where: { role: 'OWNER', isActive: true, id: { notIn: [a.id, b.id] } },
      data: { isActive: false },
    });
    const service = h.app.get(AdminUsersService);
    const actorA: AdminActor = { type: 'ADMIN', id: a.id, email: a.email, role: 'OWNER' };
    const actorB: AdminActor = { type: 'ADMIN', id: b.id, email: b.email, role: 'OWNER' };

    // Each tries to remove the other at the same moment.
    const results = await Promise.allSettled([
      service.setActive(actorA, b.id, false),
      service.setActive(actorB, a.id, false),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(
      await h.prisma.adminUser.count({ where: { role: 'OWNER', isActive: true } }),
    ).toBeGreaterThanOrEqual(1);
  });

  it('audits and announces an activation change', async () => {
    const owner = await createAdmin(h.prisma, 'OWNER');
    const target = await createAdmin(h.prisma, 'STAFF');
    const cookie = await loginAdmin(h.app, owner.email);
    await http(h.app)
      .patch(`/api/v1/admin-users/${target.id}/active`)
      .set('Cookie', cookie)
      .send({ isActive: false })
      .expect(200);
    const audit = await h.prisma.auditLog.findFirst({
      where: { subjectType: 'admin_user', subjectId: target.id, action: 'admin.active_changed' },
    });
    expect(audit?.actorId).toBe(owner.id);
  });
});
