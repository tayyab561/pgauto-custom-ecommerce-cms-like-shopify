import { createHash } from 'node:crypto';
import Stripe from 'stripe';
import type { Response } from 'supertest';
import { money } from '@pgautohub/shared';
import type {
  CreatePaymentRequest,
  CreatedPayment,
  CreatedRefund,
  RefundRequest,
} from '../src/payments/payment-gateway';
import { StripeGateway } from '../src/payments/stripe-gateway';
import type { TaxCalculator, TaxRequest, TaxResult, TaxReversalRequest } from '../src/checkout/tax';
import type { Mailer, OutgoingEmail } from '../src/email/mailer';
import { RUN_TOKEN } from './harness';

/**
 * Fakes for tests that take orders through payment (M7): the gateway faked
 * at the interface (create, cancel, refund) while webhook parsing is the real
 * StripeGateway code with the SDK's signature check; a local tax calculator
 * that also records reversals; and a mailer that keeps what it was given.
 * Nothing here touches the network.
 */

export const WEBHOOK_SECRET = 'whsec_m7_test_secret_0123456789abcdef';
export const signer = new Stripe('sk_test_m7_no_network');

export class FakeStripeGateway extends StripeGateway {
  created: CreatePaymentRequest[] = [];
  refunds: RefundRequest[] = [];
  /** Status the next refunds come back with. */
  refundStatus: CreatedRefund['status'] = 'succeeded';

  constructor() {
    super(signer, WEBHOOK_SECRET);
  }

  /** Same key → same intent, as Stripe's idempotency keys guarantee. */
  static intentId(key: string) {
    return `pi_test${createHash('sha256').update(key).digest('hex').slice(0, 20)}`;
  }

  override createPayment(request: CreatePaymentRequest): Promise<CreatedPayment> {
    this.created.push(request);
    const id = FakeStripeGateway.intentId(request.idempotencyKey);
    return Promise.resolve({
      gatewayPaymentId: id,
      clientSecret: `${id}_secret_test`,
      amount: request.amount,
    });
  }

  override cancelPayment(): Promise<'cancelled' | 'not_cancellable'> {
    return Promise.resolve('cancelled');
  }

  override refund(request: RefundRequest): Promise<CreatedRefund> {
    this.refunds.push(request);
    return Promise.resolve({
      gatewayRefundId: `re_test_${request.refundId}`,
      status: this.refundStatus,
    });
  }
}

export class FakeTax implements TaxCalculator {
  /** Tax charged on every calculation. */
  taxMinor = 1_234;
  calculations = 0;
  recorded: Array<{ reference: string; orderId: string }> = [];
  reversals: TaxReversalRequest[] = [];

  calculate(request: TaxRequest): Promise<TaxResult> {
    this.calculations += 1;
    return Promise.resolve({
      tax: money(this.taxMinor, request.currency),
      provider: 'stripe',
      reference: `taxcalc_m7_${RUN_TOKEN}_${this.calculations}`,
    });
  }

  recordTransaction(input: { reference: string; orderId: string }): Promise<string> {
    this.recorded.push(input);
    return Promise.resolve(`tax_txn_${input.orderId}`);
  }

  reverseTransaction(input: TaxReversalRequest): Promise<string> {
    this.reversals.push(input);
    return Promise.resolve(`tax_rev_${input.refundId}`);
  }
}

export class FakeMailer implements Mailer {
  readonly name = 'fake';
  sent: OutgoingEmail[] = [];
  /** When set, every send fails with it. */
  failWith: Error | null = null;

  send(email: OutgoingEmail): Promise<{ messageId: string }> {
    if (this.failWith) return Promise.reject(this.failWith);
    this.sent.push(email);
    return Promise.resolve({ messageId: `msg_${this.sent.length}_${RUN_TOKEN}` });
  }
}

export function cartCookie(res: Response): string | null {
  const cookies = (res.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
  const found = cookies.find((c) => c.startsWith('pgah_cart=') && !c.startsWith('pgah_cart=;'));
  return found ? found.split(';')[0]! : null;
}

let eventCounter = 0;
export const newEventId = () => `evt_m7_${RUN_TOKEN.replace(/-/g, '_')}_${(eventCounter += 1)}`;

export function stripeEvent(type: string, object: object, eventId = newEventId()) {
  return JSON.stringify({ id: eventId, object: 'event', type, data: { object } });
}

export function succeededEvent(
  order: { intentId: string; orderId: string; totalMinor: number },
  eventId?: string,
) {
  return stripeEvent(
    'payment_intent.succeeded',
    {
      id: order.intentId,
      object: 'payment_intent',
      amount: order.totalMinor,
      amount_received: order.totalMinor,
      currency: 'usd',
      metadata: { order_id: order.orderId },
      last_payment_error: null,
    },
    eventId,
  );
}

export function signature(payload: string) {
  return signer.webhooks.generateTestHeaderString({ payload, secret: WEBHOOK_SECRET });
}
