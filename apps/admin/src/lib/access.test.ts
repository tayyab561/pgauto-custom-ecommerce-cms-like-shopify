import { describe, expect, it } from 'vitest';
import { ADMIN_ROLES, roleHasPermission } from '@pgautohub/shared/browser';
import { canRole, permissionFor } from './access';

describe('canRole', () => {
  it('follows the shared role matrix for every role, resource and action', () => {
    for (const role of ADMIN_ROLES) {
      for (const resource of ['products', 'variants', 'shipping-rates']) {
        for (const action of ['list', 'show', 'create', 'edit', 'delete']) {
          const permission = permissionFor(resource, action)!;
          expect(canRole(role, resource, action), `${role} ${action} ${resource}`).toBe(
            roleHasPermission(role, permission),
          );
        }
      }
    }
  });

  it('lets FULFILLMENT read products but not edit them or see shipping settings', () => {
    expect(canRole('FULFILLMENT', 'products', 'list')).toBe(true);
    expect(canRole('FULFILLMENT', 'products', 'edit')).toBe(false);
    expect(canRole('FULFILLMENT', 'shipping-rates', 'list')).toBe(false);
  });

  it('lets STAFF edit products but not delete them', () => {
    expect(canRole('STAFF', 'products', 'edit')).toBe(true);
    expect(canRole('STAFF', 'products', 'delete')).toBe(false);
  });

  it('lets ADMIN read shipping rates but only OWNER change them', () => {
    expect(canRole('ADMIN', 'shipping-rates', 'list')).toBe(true);
    expect(canRole('ADMIN', 'shipping-rates', 'edit')).toBe(false);
    expect(canRole('OWNER', 'shipping-rates', 'edit')).toBe(true);
  });

  it('denies unknown resources, unknown actions and no role', () => {
    expect(canRole('OWNER', 'orders-secret', 'list')).toBe(false);
    expect(canRole('OWNER', 'products', 'export')).toBe(false);
    expect(canRole(null, 'products', 'list')).toBe(false);
  });
});
