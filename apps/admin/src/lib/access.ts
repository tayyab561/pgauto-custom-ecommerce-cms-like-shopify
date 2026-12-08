import { roleHasPermission, type AdminRole, type Permission } from '@pgautohub/shared/browser';

/**
 * Which permission each admin screen and action needs, from the same role
 * matrix the API enforces (packages/shared auth/permissions.ts). The UI only
 * hides what a role can't use; the API still refuses it (403) regardless.
 */
const RESOURCE_PERMISSIONS: Record<
  string,
  { read: Permission; write: Permission; delete: Permission }
> = {
  products: { read: 'product:read', write: 'product:write', delete: 'product:delete' },
  // Deleting a variant is an edit of its product (the API asks for product:write).
  variants: { read: 'product:read', write: 'product:write', delete: 'product:write' },
  brands: { read: 'product:read', write: 'product:write', delete: 'product:delete' },
  categories: { read: 'product:read', write: 'product:write', delete: 'product:delete' },
  collections: { read: 'product:read', write: 'product:write', delete: 'product:delete' },
  // Stock per location on the product screen; adjustments are inventory:write.
  inventory: { read: 'inventory:read', write: 'inventory:write', delete: 'inventory:write' },
  'shipping-rates': { read: 'settings:read', write: 'settings:write', delete: 'settings:write' },
};

export type AdminAction = 'list' | 'show' | 'create' | 'edit' | 'delete';

export function permissionFor(resource: string, action: string): Permission | null {
  const entry = RESOURCE_PERMISSIONS[resource];
  if (!entry) return null;
  switch (action) {
    case 'list':
    case 'show':
      return entry.read;
    case 'create':
    case 'edit':
      return entry.write;
    case 'delete':
      return entry.delete;
    default:
      return null;
  }
}

/** Unknown resources and actions are denied: the safe direction to fail. */
export function canRole(
  role: AdminRole | null | undefined,
  resource: string,
  action: string,
): boolean {
  if (!role) return false;
  const permission = permissionFor(resource, action);
  return permission !== null && roleHasPermission(role, permission);
}
