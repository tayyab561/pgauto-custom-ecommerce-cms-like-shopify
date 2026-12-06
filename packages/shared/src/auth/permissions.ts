/**
 * Role -> permission matrix (ADR 0003). Lives in code, not a table: there is
 * one operator, so versioning the matrix with the code that enforces it beats
 * a database row nobody audits.
 */

export const ADMIN_ROLES = ['OWNER', 'ADMIN', 'STAFF', 'FULFILLMENT'] as const;
export type AdminRole = (typeof ADMIN_ROLES)[number];

export const PERMISSIONS = [
  'product:read',
  'product:write',
  'product:delete',
  'inventory:read',
  'inventory:write',
  'supplier:read',
  'supplier:write',
  'supplier:sync',
  'order:read',
  'order:write',
  'order:fulfill',
  'order:refund',
  // M6: payment records (gateway ids, amounts, refunds, webhook outcomes).
  // Financial data a warehouse role has no need for.
  'payment:read',
  'customer:read',
  'customer:write',
  'discount:read',
  'discount:write',
  'feed:read',
  'feed:publish',
  'audit:read',
  'settings:read',
  'settings:write',
  'admin_user:read',
  'admin_user:write',
  // Pre-launch: queue health and failed jobs (names, ids, failure reasons;
  // never payloads). For whoever is on call, not for warehouse staff.
  'system:read',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

/**
 * OWNER holds every permission by construction, so a new permission is never
 * accidentally withheld from the owner. Every other role is an explicit list —
 * a new permission is denied to them until someone decides otherwise, which is
 * the safe direction to fail.
 */
const ROLE_PERMISSIONS: Record<AdminRole, readonly Permission[]> = {
  OWNER: PERMISSIONS,

  ADMIN: [
    'product:read',
    'product:write',
    'product:delete',
    'inventory:read',
    'inventory:write',
    'supplier:read',
    'supplier:write',
    'supplier:sync',
    'order:read',
    'order:write',
    'order:fulfill',
    'order:refund',
    'payment:read',
    'customer:read',
    'customer:write',
    'discount:read',
    'discount:write',
    'feed:read',
    'feed:publish',
    'audit:read',
    'settings:read',
    'admin_user:read',
    'system:read',
  ],

  STAFF: [
    'product:read',
    'product:write',
    'inventory:read',
    'supplier:read',
    'order:read',
    'order:write',
    'payment:read',
    'customer:read',
    'discount:read',
    'feed:read',
  ],

  FULFILLMENT: ['product:read', 'inventory:read', 'order:read', 'order:fulfill'],
};

export function permissionsForRole(role: AdminRole): readonly Permission[] {
  return ROLE_PERMISSIONS[role];
}

export function roleHasPermission(role: AdminRole, permission: Permission): boolean {
  return ROLE_PERMISSIONS[role].includes(permission);
}

/** Permissions only the owner holds — useful for tests and for the admin UI. */
export function ownerOnlyPermissions(): Permission[] {
  return PERMISSIONS.filter((p) =>
    ADMIN_ROLES.filter((r) => r !== 'OWNER').every((r) => !roleHasPermission(r, p)),
  );
}
