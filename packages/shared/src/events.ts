import type { StaffRefundReason } from './schemas/orders';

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
  'variant.created': { variantId: string; productId: string; sku: string };
  'variant.deleted': { variantId: string; productId: string; sku: string };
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
    reason: 'adjustment' | 'supplier_sync' | 'sync_rollback' | 'sale' | 'restock';
    ledgerEntryId: string;
    syncRunId?: string;
    /** M6: the paid order behind a `sale` (M7: or a `restock`). */
    orderId?: string;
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
    reason: 'cart_changed' | 'expired' | 'rereserved' | 'order_cancelled' | 'payment_canceled';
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
  'order.cancelled': {
    orderId: string;
    orderNumber: number;
    /** M7: `staff` — a paid order cancelled before it shipped, refunded and restocked. */
    reason: 'payment_timeout' | 'payment_canceled' | 'staff';
  };
  // M6 — payments. Emitted after the transaction that made them true commits.
  'payment.created': {
    paymentId: string;
    orderId: string;
    gateway: string;
    amountMinor: number;
    currency: string;
  };
  'payment.succeeded': {
    paymentId: string;
    orderId: string;
    amountMinor: number;
    currency: string;
    /** True when the order had already been cancelled for non-payment. */
    late: boolean;
  };
  /** A card attempt failed; the payment stays open for another attempt. */
  'payment.failed': { paymentId: string; orderId: string; failureCode: string | null };
  'payment.voided': { paymentId: string; orderId: string };
  /** Money arrived that does not match the order: refunded, never shipped. */
  'payment.amount_mismatch': {
    paymentId: string;
    orderId: string;
    expectedMinor: number;
    receivedMinor: number;
    currency: string;
  };
  // M7 binds here for the confirmation email and supplier notification.
  'order.paid': {
    orderId: string;
    orderNumber: number;
    paymentId: string;
    totalMinor: number;
    currency: string;
    late: boolean;
  };
  'refund.requested': {
    refundId: string;
    orderId: string;
    paymentId: string;
    amountMinor: number;
    currency: string;
    reason: RefundReason;
    /** M7: who asked — the system (M6), staff, or the gateway's dashboard. */
    kind: 'SYSTEM' | 'STAFF' | 'DASHBOARD';
  };
  'refund.succeeded': { refundId: string; orderId: string; amountMinor: number; currency: string };
  'refund.failed': { refundId: string; orderId: string; amountMinor: number; currency: string };
  'tax.recorded': { orderId: string; provider: string; reference: string };
  // M7 — orders, fulfillment, refunds, disputes, discounts, email.
  /** A refund's taxed amount was reversed with the tax provider. */
  'tax.reversed': { orderId: string; refundId: string; provider: string; reference: string };
  'order.status_changed': { orderId: string; orderNumber: number; from: string; to: string };
  'shipment.created': {
    shipmentId: string;
    orderId: string;
    supplierId: string | null;
    locationId: string | null;
    units: number;
    /** `payment`: one per warehouse when the order was paid; `staff`: created by hand. */
    source: 'payment' | 'staff';
  };
  'shipment.shipped': {
    shipmentId: string;
    orderId: string;
    carrier: string;
    trackingNumber: string;
  };
  'shipment.delivered': { shipmentId: string; orderId: string };
  'shipment.cancelled': { shipmentId: string; orderId: string };
  'dispute.opened': {
    disputeId: string;
    orderId: string;
    paymentId: string;
    amountMinor: number;
    currency: string;
    reason: string | null;
  };
  'dispute.updated': { disputeId: string; orderId: string; status: string };
  'dispute.closed': { disputeId: string; orderId: string; status: string };
  'discount_code.created': { discountCodeId: string; code: string };
  'discount_code.updated': { discountCodeId: string; code: string; changed: string[] };
  'discount.redeemed': {
    discountCodeId: string;
    code: string;
    orderId: string;
    amountMinor: number;
    currency: string;
  };
  'email.queued': { emailId: string; kind: string; orderId: string | null };
  'email.sent': { emailId: string; kind: string };
  'email.failed': { emailId: string; kind: string; attempts: number; final: boolean };
  'customer.password_reset_requested': { customerId: string };
  'customer.password_reset': { customerId: string };
  'customer.verification_requested': { customerId: string };
  'customer.email_verified': { customerId: string };
  'shipping_rate.created': { shippingRateId: string; name: string };
  'shipping_rate.updated': { shippingRateId: string; name: string };
  'shipping_rate.deleted': { shippingRateId: string; name: string };
  // M9 — GMC feed. One `feed.generated` per generation run, whatever came of it.
  'feed.generated': {
    feedRunId: string;
    status: 'PUBLISHED' | 'HALTED' | 'UNCHANGED' | 'FAILED';
    itemCount: number;
  };
  /** A feed became the one served to Merchant Center. */
  'feed.published': {
    feedRunId: string;
    itemCount: number;
    /** True when an owner/admin published a halted run on purpose. */
    acknowledged: boolean;
  };
  /** `kinds` are FeedAnomalyKind values; `anomalies` the readable messages. */
  'feed.halted': { feedRunId: string; kinds: string[]; anomalies: string[] };
  /** Published, but something an operator should look at (price swings, exclusions). */
  'feed.warned': { feedRunId: string; kinds: string[]; anomalies: string[] };
  /**
   * Pre-launch: a background job failed its last attempt (the worker gives up
   * on it). `reason` is the error message, redacted and truncated.
   */
  'job.failed': {
    queue: string;
    jobName: string;
    jobId: string | null;
    attemptsMade: number;
    reason: string;
  };
}

/**
 * Why a refund was made: the system's own reasons (M6), a staff reason (M7),
 * or `dashboard` for one made in the gateway's dashboard and mirrored here.
 */
export type RefundReason =
  | 'late_payment_out_of_stock'
  | 'duplicate_payment'
  | 'amount_mismatch'
  | StaffRefundReason
  | 'dashboard';

export type DomainEventName = keyof DomainEventMap;

export interface DomainEvent<K extends DomainEventName = DomainEventName> {
  name: K;
  payload: DomainEventMap[K];
  occurredAt: Date;
}
