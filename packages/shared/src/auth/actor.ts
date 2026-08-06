import type { AdminRole } from './permissions';

/**
 * Who is performing a write. Services take an Actor explicitly rather than
 * reading ambient request state, so permission checks are testable and queue
 * workers and CLI scripts can act as SYSTEM without faking an HTTP request.
 */

export interface RequestContext {
  ip?: string;
  userAgent?: string;
}

export interface AdminActor extends RequestContext {
  type: 'ADMIN';
  id: string;
  email: string;
  role: AdminRole;
}

export interface CustomerActor extends RequestContext {
  type: 'CUSTOMER';
  id: string;
  email: string;
}

/** Background jobs and migrations. `reason` is recorded in the audit trail. */
export interface SystemActor extends RequestContext {
  type: 'SYSTEM';
  reason: string;
}

export type Actor = AdminActor | CustomerActor | SystemActor;

export function isAdmin(actor: Actor): actor is AdminActor {
  return actor.type === 'ADMIN';
}

export function systemActor(reason: string): SystemActor {
  return { type: 'SYSTEM', reason };
}

export function describeActor(actor: Actor): string {
  switch (actor.type) {
    case 'ADMIN':
      return `admin ${actor.email} (${actor.role})`;
    case 'CUSTOMER':
      return `customer ${actor.email}`;
    case 'SYSTEM':
      return `system (${actor.reason})`;
  }
}
