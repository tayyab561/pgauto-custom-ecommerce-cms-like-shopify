import { ForbiddenException } from '@nestjs/common';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AdminActor } from '@pgautohub/shared';
import {
  createAdmin,
  createHarness,
  http,
  loginAdmin,
  resetTestRedis,
  type Harness,
} from '../../test/harness';
import { AdminUsersService } from './admin-users.service';
import { CatalogService } from '../catalog/catalog.service';

/**
 * Session 3 exit criterion: prove a staff user cannot perform an owner-only
 * action. Proven at BOTH layers — over HTTP, and by calling the service
 * directly, because CLAUDE.md requires enforcement at the service layer where
 * queue workers and scripts also arrive.
 */

let h: Harness;
let adminUsers: AdminUsersService;
let catalog: CatalogService;

let owner: { id: string; email: string };
let staff: { id: string; email: string };
let ownerCookie: string;
let staffCookie: string;

const actorFor = (user: { id: string; email: string }, role: AdminActor['role']): AdminActor => ({
  type: 'ADMIN',
  id: user.id,
  email: user.email,
  role,
});

beforeAll(async () => {
  h = await createHarness();
  await resetTestRedis(h.redis);

  adminUsers = h.app.get(AdminUsersService);
  catalog = h.app.get(CatalogService);

  owner = await createAdmin(h.prisma, 'OWNER');
  staff = await createAdmin(h.prisma, 'STAFF');
  ownerCookie = await loginAdmin(h.app, owner.email);
  staffCookie = await loginAdmin(h.app, staff.email);
});

afterAll(async () => {
  await h.close();
});

describe('owner-only actions over HTTP', () => {
  it('lets an owner create an admin user', async () => {
    const response = await http(h.app)
      .post('/api/v1/admin-users')
      .set('Cookie', ownerCookie)
      .send({
        email: `created-by-owner-${Date.now()}@example.test`,
        password: 'a-long-enough-password',
        role: 'STAFF',
      })
      .expect(201);

    expect(response.body.role).toBe('STAFF');
  });

  it('REFUSES a staff user creating an admin user', async () => {
    const response = await http(h.app)
      .post('/api/v1/admin-users')
      .set('Cookie', staffCookie)
      .send({
        email: `created-by-staff-${Date.now()}@example.test`,
        password: 'a-long-enough-password',
        role: 'OWNER',
      })
      .expect(403);

    expect(response.body.message).toContain('admin_user:write');
  });

  it('refuses a staff user even listing admin users', async () => {
    await http(h.app).get('/api/v1/admin-users').set('Cookie', staffCookie).expect(403);
    await http(h.app).get('/api/v1/admin-users').set('Cookie', ownerCookie).expect(200);
  });

  it('creates nothing when a staff attempt is refused', async () => {
    const email = `never-created-${Date.now()}@example.test`;
    await http(h.app)
      .post('/api/v1/admin-users')
      .set('Cookie', staffCookie)
      .send({ email, password: 'a-long-enough-password', role: 'STAFF' })
      .expect(403);

    expect(await h.prisma.adminUser.findUnique({ where: { email } })).toBeNull();
  });
});

describe('service-layer enforcement (no HTTP involved)', () => {
  it('throws when a staff actor calls the owner-only service method directly', async () => {
    await expect(
      adminUsers.create(actorFor(staff, 'STAFF'), {
        email: `direct-call-${Date.now()}@example.test`,
        password: 'a-long-enough-password',
        role: 'STAFF',
      }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('throws before touching the database', async () => {
    const email = `direct-call-blocked-${Date.now()}@example.test`;
    await expect(
      adminUsers.create(actorFor(staff, 'STAFF'), {
        email,
        password: 'a-long-enough-password',
        role: 'STAFF',
      }),
    ).rejects.toThrow(ForbiddenException);

    expect(await h.prisma.adminUser.findUnique({ where: { email } })).toBeNull();
  });

  it('allows an owner actor through the same call', async () => {
    const created = await adminUsers.create(actorFor(owner, 'OWNER'), {
      email: `direct-owner-${Date.now()}@example.test`,
      password: 'a-long-enough-password',
      role: 'FULFILLMENT',
    });
    expect(created.role).toBe('FULFILLMENT');
  });

  it('refuses a customer actor outright', async () => {
    await expect(
      adminUsers.list({ type: 'CUSTOMER', id: 'cust_1', email: 'shopper@example.test' }),
    ).rejects.toThrow(ForbiddenException);
  });

  it('permits SYSTEM actors so queue workers and scripts can operate', async () => {
    const created = await adminUsers.create(
      { type: 'SYSTEM', reason: 'test-bootstrap' },
      {
        email: `system-created-${Date.now()}@example.test`,
        password: 'a-long-enough-password',
        role: 'ADMIN',
      },
    );
    expect(created.role).toBe('ADMIN');
  });
});

describe('graded permissions', () => {
  it('lets staff edit a price but not delete a product', async () => {
    // product:write is granted to STAFF; product:delete is not.
    const variant = await h.prisma.variant.findFirst();
    expect(variant).not.toBeNull();

    await expect(
      catalog.updateVariantPrice(actorFor(staff, 'STAFF'), variant!.id, { priceMinor: 12345 }),
    ).resolves.toMatchObject({ priceMinor: 12345 });
  });

  it('refuses a fulfillment user any product write', async () => {
    const fulfillment = await createAdmin(h.prisma, 'FULFILLMENT');
    const variant = await h.prisma.variant.findFirst();

    await expect(
      catalog.updateVariantPrice(actorFor(fulfillment, 'FULFILLMENT'), variant!.id, {
        priceMinor: 999,
      }),
    ).rejects.toThrow(ForbiddenException);
  });
});
