import Stripe from 'stripe';
import { z } from 'zod';
import { money } from '@pgautohub/shared';
import {
  type CreatePaymentRequest,
  type CreatedPayment,
  type CreatedRefund,
  type GatewayEvent,
  type GatewayRefundStatus,
  type PaymentGateway,
  type RefundRequest,
  GatewayError,
  WebhookPayloadError,
  WebhookSignatureError,
} from './payment-gateway';

/**
 * Stripe implementation of PaymentGateway (PaymentIntents, card payments with
 * automatic capture; 3-D Secure handled by Stripe.js in the browser).
 *
 * Dependency: the official `stripe` SDK rather than fetch + node:crypto. The
 * calls we make are few, but the SDK pins the API version, retries safely
 * with idempotency keys, types every object, and implements webhook
 * signature verification (timestamp tolerance, multiple v1 signatures during
 * secret rotation, constant-time compare) as Stripe specifies it. Reproducing
 * that by hand is exactly the payment-security code a solo shop should not
 * own.
 *
 * Webhook payloads are verified first, then parsed with zod schemas that
 * accept only the fields we act on: a verified event of a type we handle but
 * with an unexpected shape is a WebhookPayloadError (400, Stripe retries and
 * the logs say why) — never a half-understood state change.
 */

const lower = (currency: string) => currency.toLowerCase();
const upper = (currency: string) => currency.toUpperCase();

const envelopeSchema = z.object({
  id: z.string().min(1).max(255),
  type: z.string().min(1).max(255),
  data: z.object({ object: z.unknown() }),
});

const currencySchema = z.string().regex(/^[a-zA-Z]{3}$/);

const paymentIntentSchema = z.object({
  id: z.string().regex(/^pi_[A-Za-z0-9_]+$/),
  object: z.literal('payment_intent'),
  amount: z.number().int().min(0),
  amount_received: z.number().int().min(0),
  currency: currencySchema,
  metadata: z.record(z.string(), z.string()).nullish(),
  last_payment_error: z
    .object({ code: z.string().nullish(), decline_code: z.string().nullish() })
    .nullish(),
});

const refundSchema = z.object({
  id: z.string().regex(/^(re|pyr)_[A-Za-z0-9_]+$/),
  object: z.literal('refund'),
  amount: z.number().int().min(0).nullish(),
  currency: currencySchema.nullish(),
  status: z.string().nullish(),
  payment_intent: z.string().nullish(),
  metadata: z.record(z.string(), z.string()).nullish(),
});

const disputeSchema = z.object({
  id: z.string().regex(/^(dp|du)_[A-Za-z0-9_]+$/),
  object: z.literal('dispute'),
  amount: z.number().int().min(0),
  currency: currencySchema,
  reason: z.string().max(100).nullish(),
  status: z.string().min(1).max(50),
  payment_intent: z.string().nullish(),
});

/** Dispute statuses after which nothing more happens. */
const CLOSED_DISPUTE_STATUSES = new Set(['won', 'lost', 'warning_closed', 'prevented']);

/** Our metadata keys on every PaymentIntent and Refund. */
const ORDER_ID_KEY = 'order_id';
const REFUND_ID_KEY = 'refund_id';

function refundStatus(status: string | null | undefined): GatewayRefundStatus {
  if (status === 'succeeded') return 'succeeded';
  if (status === 'failed' || status === 'canceled') return 'failed';
  return 'pending';
}

/** Reduces a Stripe error to a message safe to log and whether retrying could help. */
function toGatewayError(err: unknown, action: string): GatewayError {
  if (err instanceof Stripe.errors.StripeError) {
    const retryable =
      err instanceof Stripe.errors.StripeConnectionError ||
      err instanceof Stripe.errors.StripeAPIError ||
      err instanceof Stripe.errors.StripeRateLimitError ||
      (err.statusCode ?? 0) >= 500;
    return new GatewayError(
      `Stripe ${action} failed: ${err.type}${err.code ? `/${err.code}` : ''} (request ${err.requestId ?? 'n/a'})`,
      retryable,
    );
  }
  return new GatewayError(`Stripe ${action} failed: ${String(err)}`, true);
}

export class StripeGateway implements PaymentGateway {
  readonly name = 'stripe';
  readonly signatureHeader = 'stripe-signature';

  constructor(
    private readonly stripe: Stripe,
    private readonly webhookSecret: string,
  ) {}

  async createPayment(request: CreatePaymentRequest): Promise<CreatedPayment> {
    try {
      const intent = await this.stripe.paymentIntents.create(
        {
          amount: request.amount.amountMinor,
          currency: lower(request.amount.currency),
          automatic_payment_methods: { enabled: true },
          receipt_email: request.email,
          description: `Order #${request.orderNumber}`,
          metadata: {
            [ORDER_ID_KEY]: request.orderId,
            order_number: String(request.orderNumber),
            ...(request.taxReference ? { tax_calculation: request.taxReference } : {}),
          },
        },
        { idempotencyKey: request.idempotencyKey },
      );
      if (!intent.client_secret) throw new GatewayError('Stripe returned no client secret', true);
      return {
        gatewayPaymentId: intent.id,
        clientSecret: intent.client_secret,
        amount: money(intent.amount, upper(intent.currency)),
      };
    } catch (err) {
      if (err instanceof GatewayError) throw err;
      throw toGatewayError(err, 'create payment');
    }
  }

  async cancelPayment(
    gatewayPaymentId: string,
    idempotencyKey: string,
  ): Promise<'cancelled' | 'not_cancellable'> {
    try {
      await this.stripe.paymentIntents.cancel(
        gatewayPaymentId,
        { cancellation_reason: 'abandoned' },
        { idempotencyKey },
      );
      return 'cancelled';
    } catch (err) {
      // Succeeded, processing or already canceled: Stripe answers 400
      // payment_intent_unexpected_state. The webhook for its real state decides.
      if (
        err instanceof Stripe.errors.StripeInvalidRequestError &&
        err.code === 'payment_intent_unexpected_state'
      ) {
        return 'not_cancellable';
      }
      throw toGatewayError(err, 'cancel payment');
    }
  }

  async refund(request: RefundRequest): Promise<CreatedRefund> {
    try {
      const refund = await this.stripe.refunds.create(
        {
          payment_intent: request.gatewayPaymentId,
          amount: request.amount.amountMinor,
          metadata: { [REFUND_ID_KEY]: request.refundId },
        },
        { idempotencyKey: request.idempotencyKey },
      );
      return { gatewayRefundId: refund.id, status: refundStatus(refund.status) };
    } catch (err) {
      throw toGatewayError(err, 'refund');
    }
  }

  parseWebhook(rawBody: Buffer, signature: string | undefined): GatewayEvent {
    if (!signature) throw new WebhookSignatureError('Missing Stripe-Signature header');
    let verified: unknown;
    try {
      // Verifies the HMAC over the exact bytes and the timestamp (5-minute
      // tolerance), then parses. A replay of an old signed body fails here.
      verified = this.stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
    } catch (err) {
      if (err instanceof Stripe.errors.StripeSignatureVerificationError) {
        throw new WebhookSignatureError();
      }
      throw new WebhookPayloadError('Webhook body is not a Stripe event');
    }

    const envelope = envelopeSchema.safeParse(verified);
    if (!envelope.success) throw new WebhookPayloadError('Malformed Stripe event envelope');
    const { id: eventId, type } = envelope.data;
    const object = envelope.data.data.object;

    switch (type) {
      case 'payment_intent.succeeded':
      case 'payment_intent.payment_failed':
      case 'payment_intent.canceled': {
        const parsed = paymentIntentSchema.safeParse(object);
        if (!parsed.success) throw new WebhookPayloadError(`Malformed ${type} payload`);
        const intent = parsed.data;
        const orderId = intent.metadata?.[ORDER_ID_KEY] ?? null;
        if (type === 'payment_intent.succeeded') {
          return {
            kind: 'payment_succeeded',
            eventId,
            type,
            gatewayPaymentId: intent.id,
            orderId,
            amountReceived: money(intent.amount_received, upper(intent.currency)),
          };
        }
        if (type === 'payment_intent.payment_failed') {
          const error = intent.last_payment_error;
          return {
            kind: 'payment_failed',
            eventId,
            type,
            gatewayPaymentId: intent.id,
            orderId,
            failureCode: error?.decline_code ?? error?.code ?? null,
          };
        }
        return { kind: 'payment_canceled', eventId, type, gatewayPaymentId: intent.id, orderId };
      }
      case 'refund.created':
      case 'refund.updated':
      case 'refund.failed': {
        const parsed = refundSchema.safeParse(object);
        if (!parsed.success) throw new WebhookPayloadError(`Malformed ${type} payload`);
        const { amount, currency } = parsed.data;
        return {
          kind: 'refund_updated',
          eventId,
          type,
          gatewayRefundId: parsed.data.id,
          refundId: parsed.data.metadata?.[REFUND_ID_KEY] ?? null,
          gatewayPaymentId: parsed.data.payment_intent ?? null,
          status: type === 'refund.failed' ? 'failed' : refundStatus(parsed.data.status),
          amount:
            amount !== null && amount !== undefined && currency
              ? money(amount, upper(currency))
              : null,
        };
      }
      case 'charge.dispute.created':
      case 'charge.dispute.updated':
      case 'charge.dispute.closed':
      case 'charge.dispute.funds_withdrawn':
      case 'charge.dispute.funds_reinstated': {
        const parsed = disputeSchema.safeParse(object);
        if (!parsed.success) throw new WebhookPayloadError(`Malformed ${type} payload`);
        const dispute = parsed.data;
        return {
          kind: 'dispute_updated',
          eventId,
          type,
          gatewayDisputeId: dispute.id,
          gatewayPaymentId: dispute.payment_intent ?? null,
          amount: money(dispute.amount, upper(dispute.currency)),
          reason: dispute.reason ?? null,
          status: dispute.status,
          closed: CLOSED_DISPUTE_STATUSES.has(dispute.status),
        };
      }
      default:
        return { kind: 'ignored', eventId, type };
    }
  }
}

/** Shared by the gateway and the Stripe Tax calculator. */
export function createStripeClient(secretKey: string): Stripe {
  return new Stripe(secretKey, {
    maxNetworkRetries: 2,
    timeout: 20_000,
    appInfo: { name: 'pgautohub' },
  });
}
