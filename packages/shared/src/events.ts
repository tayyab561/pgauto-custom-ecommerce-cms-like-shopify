/**
 * Domain events (CLAUDE.md: every service-layer write emits one).
 * Past tense, dot-namespaced. The payload types are the contract that later
 * consumers — search indexing, feed regeneration, webhooks — will bind to.
 */

export interface DomainEventMap {
  'admin.logged_in': { adminUserId: string; email: string; ip?: string };
  'admin.login_failed': { email: string; reason: 'credentials' | 'totp' | 'inactive'; ip?: string };
  'admin.logged_out': { adminUserId: string };
  'admin.created': { adminUserId: string; email: string; role: string };
  'admin.password_changed': { adminUserId: string };
  'admin.active_changed': { adminUserId: string; isActive: boolean };
  'admin.totp_enabled': { adminUserId: string };
  'admin.totp_disabled': { adminUserId: string };
  'customer.registered': { customerId: string; email: string };
  // ip is carried for account-takeover investigation. Customer logins are not
  // written to audit_logs — they are not state changes, and at storefront
  // volume they would bury the admin actions the trail exists to surface.
  'customer.logged_in': { customerId: string; email: string; ip?: string };
  'customer.logged_out': { customerId: string };
  'variant.price_changed': {
    variantId: string;
    sku: string;
    beforeMinor: number;
    afterMinor: number;
    currency: string;
  };
  'product.created': { productId: string; handle: string; variantCount: number };
  'product.updated': { productId: string; handle: string; changed: string[] };
  'product.deleted': { productId: string; handle: string };
  'product.status_changed': { productId: string; from: string; to: string };
  'variant.updated': { variantId: string; sku: string; changed: string[] };
  'media.uploaded': { mediaAssetId: string; filename: string; bytes: number };
  'media.derivatives_ready': { mediaAssetId: string; derivativeCount: number };
  'media.updated': { mediaAssetId: string };
  'media.deleted': { mediaAssetId: string };
  'import.analyzed': { importRunId: string; totalRows: number; errorCount: number };
  'import.applied': { importRunId: string; createCount: number; updateCount: number };
  // One per inventory level whose on_hand changed, after the change commits.
  'inventory.changed': {
    variantId: string;
    sku: string;
    locationCode: string;
    beforeOnHand: number;
    afterOnHand: number;
    reason: 'adjustment' | 'supplier_sync' | 'sync_rollback';
    ledgerEntryId: string;
    syncRunId?: string;
  };
  // Emitted by AvailabilityService.refresh for snapshots that actually moved.
  // The M9 feed binds here: it is the "page and feed may now say something
  // different" signal.
  'availability.changed': { variantIds: string[] };
  'supplier.profile_updated': { supplierId: string; format: string };
  'sync.analyzed': {
    syncRunId: string;
    supplierId: string;
    changedCount: number;
    errorCount: number;
  };
  'sync.halted': { syncRunId: string; supplierId: string; anomalies: string[] };
  'sync.applied': { syncRunId: string; supplierId: string; changedCount: number };
  'sync.rolled_back': { syncRunId: string; supplierId: string; reversedCount: number };
  // M5 — cart and checkout. Reservations change `reserved`, which feeds
  // availability, so the refresh listener binds to both inventory events.
  'inventory.reserved': { checkoutId: string; variantIds: string[]; units: number };
  'inventory.released': {
    variantIds: string[];
    units: number;
    reason: 'cart_changed' | 'expired' | 'rereserved' | 'order_cancelled';
    checkoutIds: string[];
  };
  'cart.created': { cartId: string; customerId: string | null };
  'cart.line_changed': {
    cartId: string;
    variantId: string;
    fromQuantity: number;
    toQuantity: number;
  };
  'cart.merged': { fromCartId: string; intoCartId: string; customerId: string };
  'checkout.started': { checkoutId: string; cartId: string };
  'checkout.updated': { checkoutId: string; changed: string[] };
  'order.created': {
    orderId: string;
    orderNumber: number;
    checkoutId: string;
    customerId: string | null;
    totalMinor: number;
    currency: string;
  };
  'order.cancelled': { orderId: string; orderNumber: number; reason: 'payment_timeout' };
  'shipping_rate.created': { shippingRateId: string; name: string };
  'shipping_rate.updated': { shippingRateId: string; name: string };
  'shipping_rate.deleted': { shippingRateId: string; name: string };
}

export type DomainEventName = keyof DomainEventMap;

export interface DomainEvent<K extends DomainEventName = DomainEventName> {
  name: K;
  payload: DomainEventMap[K];
  occurredAt: Date;
}
