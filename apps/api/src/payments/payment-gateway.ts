import type { Money } from '@pgautohub/shared';

/**
 * The payment gateway seam (ADR 0002, M6: designed for a second provider,
 * only Stripe implemented).
 *
 * Everything the store needs from a payment provider, in the store's terms:
 * money as integer minor units, our order ids, and webhook events reduced to
 * the handful of facts PaymentsService acts on. Nothing provider-specific
 * leaks past this file's types — a PayPal implementation (v2) would map its
 * own payloads onto the same GatewayEvent union.
 *
 * Methods that call the provider are never called inside a database
 * transaction. Every one that changes state at the provider takes an
 * idempotency key, so a retried request or job can't charge, refund or cancel
 * twice.
 */

export interface CreatePaymentRequest {
  orderId: string;
  orderNumber: number;
  /** The order's total, read from the database. Never a client value. */
  amount: Money;
  email: string;
  /** The tax provider's calculation for this order, when there is one. */
  taxReference: string | null;
  idempotencyKey: string;
}

export interface CreatedPayment {
  gatewayPaymentId: string;
  /** Handed to the storefront to confirm the payment in the browser. Never logged or stored. */
  clientSecret: string;
  amount: Money;
}

export interface RefundRequest {
  /** Our refund id, attached to the provider's refund so its webhook can find our row. */
  refundId: string;
  gatewayPaymentId: string;
  amount: Money;
  idempotencyKey: string;
}

export type GatewayRefundStatus = 'pending' | 'succeeded' | 'failed';

export interface CreatedRefund {
  gatewayRefundId: string;
  status: GatewayRefundStatus;
}

interface EventBase {
  /** The provider's event id: the exactly-once key. */
  eventId: string;
  /** The provider's event type, recorded as received. */
  type: string;
}

/** A webhook event, reduced to what the store acts on. */
export type GatewayEvent =
  | (EventBase & {
      kind: 'payment_succeeded';
      gatewayPaymentId: string;
      /** Our order id as we attached it at creation, or null if absent. */
      orderId: string | null;
      amountReceived: Money;
    })
  | (EventBase & {
      kind: 'payment_failed';
      gatewayPaymentId: string;
      orderId: string | null;
      failureCode: string | null;
    })
  | (EventBase & { kind: 'payment_canceled'; gatewayPaymentId: string; orderId: string | null })
  | (EventBase & {
      kind: 'refund_updated';
      gatewayRefundId: string;
      /** Our refund id, when the refund was created by us. */
      refundId: string | null;
      gatewayPaymentId: string | null;
      status: GatewayRefundStatus;
      /** M7: the refund's amount, so one made in the provider's dashboard can be recorded. */
      amount: Money | null;
    })
  | (EventBase & {
      /** M7: a chargeback was opened, changed or closed. */
      kind: 'dispute_updated';
      gatewayDisputeId: string;
      gatewayPaymentId: string | null;
      amount: Money;
      reason: string | null;
      /** The provider's status word (needs_response, under_review, won, lost, …). */
      status: string;
      closed: boolean;
    })
  | (EventBase & { kind: 'ignored' });

export interface PaymentGateway {
  /** Stored in `payments.gateway` and the webhook route: `/webhooks/:name`. */
  readonly name: string;
  /** The request header carrying the webhook signature (lower case). */
  readonly signatureHeader: string;

  createPayment(request: CreatePaymentRequest): Promise<CreatedPayment>;

  /**
   * Cancels an unpaid payment. `not_cancellable` when it can no longer be
   * cancelled (it succeeded, or is mid-confirmation): its webhook decides.
   */
  cancelPayment(
    gatewayPaymentId: string,
    idempotencyKey: string,
  ): Promise<'cancelled' | 'not_cancellable'>;

  refund(request: RefundRequest): Promise<CreatedRefund>;

  /**
   * Verifies the signature over the exact bytes received and parses the
   * event. Throws WebhookSignatureError for a missing/bad/stale signature and
   * WebhookPayloadError for a verified event whose shape we don't accept.
   * Pure: no network, no database.
   */
  parseWebhook(rawBody: Buffer, signature: string | undefined): GatewayEvent;
}

export const PAYMENT_GATEWAY = Symbol('PAYMENT_GATEWAY');

export class WebhookSignatureError extends Error {
  constructor(message = 'Invalid webhook signature') {
    super(message);
    this.name = 'WebhookSignatureError';
  }
}

export class WebhookPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookPayloadError';
  }
}

/** The provider refused or failed a call. `message` never carries secrets. */
export class GatewayError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean,
  ) {
    super(message);
    this.name = 'GatewayError';
  }
}
