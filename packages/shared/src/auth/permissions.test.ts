import { describe, expect, it } from 'vitest';
import {
  ADMIN_ROLES,
  PERMISSIONS,
  ownerOnlyPermissions,
  permissionsForRole,
  roleHasPermission,
} from './permissions';

describe('RBAC matrix', () => {
  it('gives the owner every permission', () => {
    for (const permission of PERMISSIONS) {
      expect(roleHasPermission('OWNER', permission)).toBe(true);
    }
  });

  it('reserves admin user management to the owner', () => {
    expect(ownerOnlyPermissions()).toContain('admin_user:write');
    expect(ownerOnlyPermissions()).toContain('settings:write');

    for (const role of ADMIN_ROLES.filter((r) => r !== 'OWNER')) {
      expect(roleHasPermission(role, 'admin_user:write')).toBe(false);
      expect(roleHasPermission(role, 'settings:write')).toBe(false);
    }
  });

  it('withholds destructive and financial actions from staff', () => {
    expect(roleHasPermission('STAFF', 'product:read')).toBe(true);
    expect(roleHasPermission('STAFF', 'product:write')).toBe(true);

    expect(roleHasPermission('STAFF', 'product:delete')).toBe(false);
    expect(roleHasPermission('STAFF', 'order:refund')).toBe(false);
    expect(roleHasPermission('STAFF', 'supplier:sync')).toBe(false);
    expect(roleHasPermission('STAFF', 'inventory:write')).toBe(false);
    expect(roleHasPermission('STAFF', 'feed:publish')).toBe(false);
    // Staff may see payments (customer service) but never refund them.
    expect(roleHasPermission('STAFF', 'payment:read')).toBe(true);
    expect(roleHasPermission('FULFILLMENT', 'payment:read')).toBe(false);
  });

  it('shows queue health to owner and admin only (pre-launch)', () => {
    expect(roleHasPermission('OWNER', 'system:read')).toBe(true);
    expect(roleHasPermission('ADMIN', 'system:read')).toBe(true);
    expect(roleHasPermission('STAFF', 'system:read')).toBe(false);
    expect(roleHasPermission('FULFILLMENT', 'system:read')).toBe(false);
  });

  it('limits fulfillment to reading and shipping orders', () => {
    expect(permissionsForRole('FULFILLMENT')).toEqual([
      'product:read',
      'inventory:read',
      'order:read',
      'order:fulfill',
    ]);
  });

  it('denies a permission to non-owner roles until it is granted explicitly', () => {
    // A new permission added to PERMISSIONS reaches OWNER automatically and
    // everyone else not at all — failing closed.
    for (const role of ADMIN_ROLES.filter((r) => r !== 'OWNER')) {
      const granted = permissionsForRole(role);
      expect(granted.length).toBeLessThan(PERMISSIONS.length);
      for (const permission of granted) {
        expect(PERMISSIONS).toContain(permission);
      }
    }
  });

  it('grants no permission that is not declared in PERMISSIONS', () => {
    for (const role of ADMIN_ROLES) {
      for (const permission of permissionsForRole(role)) {
        expect(PERMISSIONS).toContain(permission);
      }
    }
  });
});
