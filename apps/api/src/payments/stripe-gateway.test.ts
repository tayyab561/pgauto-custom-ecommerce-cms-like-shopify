import { describe, expect, it } from 'vitest';
import Stripe from 'stripe';
import { StripeGateway } from './stripe-gateway';
import { WebhookPayloadError, WebhookSignatureError } from './payment-gateway';

/**
 * The Stripe gateway's webhook parsing, with the SDK's real signature
 * verification and no network: the client is built with a dummy key and only
 * its local crypto is used.
 */

const SECRET = 'whsec_unit_test_secret_0123456789abcdef';
const stripe = new Stripe('sk_test_unit_no_network');
const gateway = new StripeGateway(stripe, SECRET);

function sign(payload: string, options: { secret?: string; timestamp?: number } = {}) {
  return stripe.webhooks.generateTestHeaderString({
    payload,
    secret: options.secret ?? SECRET,
    ...(options.timestamp ? { timestamp: options.timestamp } : {}),
  });
}

function intentEvent(type: string, object: Record<string, unknown>, id = 'evt_unit_1') {
  return JSON.stringify({ id, object: 'event', type, data: { object } });
}

const intent = {
  id: 'pi_unit123',
  object: 'payment_intent',
  amount: 105_000,
  amount_received: 105_000,
  currency: 'usd',
  metadata: { order_id: 'order_1', order_number: '1001' },
};

describe('StripeGateway.parseWebhook', () => {
  it('turns a signed payment_intent.succeeded into our terms (minor units, upper-case currency, our order id)', () => {
    const body = intentEvent('payment_intent.succeeded', intent);
    expect(gateway.parseWebhook(Buffer.from(body), sign(body))).toEqual({
      kind: 'payment_succeeded',
      eventId: 'evt_unit_1',
      type: 'payment_intent.succeeded',
      gatewayPaymentId: 'pi_unit123',
      orderId: 'order_1',
      amountReceived: { amountMinor: 105_000, currency: 'USD' },
    });
  });

  it('reports the decline code of a failed attempt and parses cancellations', () => {
    const failed = intentEvent('payment_intent.payment_failed', {
      ...intent,
      amount_received: 0,
      last_payment_error: { code: 'card_declined', decline_code: 'insufficient_funds' },
    });
    expect(gateway.parseWebhook(Buffer.from(failed), sign(failed))).toMatchObject({
      kind: 'payment_failed',
      failureCode: 'insufficient_funds',
    });
    const canceled = intentEvent('payment_intent.canceled', { ...intent, amount_received: 0 });
    expect(gateway.parseWebhook(Buffer.from(canceled), sign(canceled))).toMatchObject({
      kind: 'payment_canceled',
      gatewayPaymentId: 'pi_unit123',
    });
  });

  it('reads our refund id back from refund metadata', () => {
    const body = intentEvent('refund.updated', {
      id: 're_unit1',
      object: 'refund',
      status: 'succeeded',
      payment_intent: 'pi_unit123',
      metadata: { refund_id: 'our_refund_1' },
    });
    expect(gateway.parseWebhook(Buffer.from(body), sign(body))).toMatchObject({
      kind: 'refund_updated',
      gatewayRefundId: 're_unit1',
      refundId: 'our_refund_1',
      status: 'succeeded',
    });
  });

  it('acknowledges event types it does not act on', () => {
    const body = intentEvent('customer.created', { id: 'cus_1', object: 'customer' });
    expect(gateway.parseWebhook(Buffer.from(body), sign(body))).toEqual({
      kind: 'ignored',
      eventId: 'evt_unit_1',
      type: 'customer.created',
    });
  });

  it('rejects a missing signature, a wrong secret, a stale timestamp and a body changed after signing', () => {
    const body = intentEvent('payment_intent.succeeded', intent);
    expect(() => gateway.parseWebhook(Buffer.from(body), undefined)).toThrow(WebhookSignatureError);
    expect(() =>
      gateway.parseWebhook(Buffer.from(body), sign(body, { secret: 'whsec_someone_else' })),
    ).toThrow(WebhookSignatureError);
    // Stripe's default tolerance is 5 minutes: an hour-old signed body is a replay.
    const stale = sign(body, { timestamp: Math.floor(Date.now() / 1000) - 3600 });
    expect(() => gateway.parseWebhook(Buffer.from(body), stale)).toThrow(WebhookSignatureError);
    const tampered = body.replace('105000,"currency"', '1,"currency"');
    expect(tampered).not.toBe(body);
    expect(() => gateway.parseWebhook(Buffer.from(tampered), sign(body))).toThrow(
      WebhookSignatureError,
    );
  });

  it('refuses a verified event of a handled type whose shape is wrong', () => {
    const fractional = intentEvent('payment_intent.succeeded', {
      ...intent,
      amount_received: 10.5,
    });
    expect(() => gateway.parseWebhook(Buffer.from(fractional), sign(fractional))).toThrow(
      WebhookPayloadError,
    );
    const notAnIntent = intentEvent('payment_intent.succeeded', { ...intent, id: 'ch_123' });
    expect(() => gateway.parseWebhook(Buffer.from(notAnIntent), sign(notAnIntent))).toThrow(
      WebhookPayloadError,
    );
    const noEnvelope = JSON.stringify({ hello: 'world' });
    expect(() => gateway.parseWebhook(Buffer.from(noEnvelope), sign(noEnvelope))).toThrow(
      WebhookPayloadError,
    );
  });
});
