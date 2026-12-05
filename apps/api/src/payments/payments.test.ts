import { createHash } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Response } from 'supertest';
import Stripe from 'stripe';
import { type DomainEvent, type DomainEventName, money } from '@pgautohub/shared';
import {
  createAdmin,
  createHarness,
  http,
  loginAdmin,
  resetTestRedis,
  RUN_TOKEN,
  type Harness,
} from '../../test/harness';
import {
  ADDRESS,
  createCustomer,
  createSellable,
  ensureTestRate,
  reservedState,
  type Sellable,
} from '../../test/checkout-fixtures';
import { DomainEventsService } from '../common/domain-events.service';
import { SessionService } from '../auth/session.service';
import { AvailabilityService } from '../inventory/availability.service';
import { CheckoutService } from '../checkout/checkout.service';
import {
  TAX_CALCULATOR,
  TaxAddressError,
  type TaxCalculator,
  type TaxRequest,
  type TaxResult,
} from '../checkout/tax';
import { JobDispatcherService } from '../jobs/job-dispatcher.service';
import {
  type CreatePaymentRequest,
  type CreatedPayment,
  type CreatedRefund,
  type RefundRequest,
  GatewayError,
  PAYMENT_GATEWAY,
} from './payment-gateway';
import { StripeGateway } from './stripe-gateway';
import { PaymentsService } from './payments.service';

/**
 * M6 exit criteria: a PaymentIntent for the server-side total only; webhook
 * intake that verifies signatures and applies each event exactly once (also
 * under concurrent redelivery); payment commits the order's reservations as a
 * SALE so reserved, on_hand and the ledger agree; failure/cancel paths; late
 * payment after the sweep cancelled the order; refunds and tax records through
 * the reconcile job; authz and query counts on the admin routes.
 *
 * No Stripe network calls: the gateway is faked AT THE INTERFACE (create,
 * cancel, refund), while webhook parsing is the real StripeGateway code with
 * the SDK's real signature verification against a test secret.
 */

const WEBHOOK_SECRET = 'whsec_m6_test_secret_0123456789abcdef';
const signer = new Stripe('sk_test_m6_no_network');

class FakeStripeGateway extends StripeGateway {
  created: CreatePaymentRequest[] = [];
  refunds: RefundRequest[] = [];
  cancelled: Array<{ id: string; key: string }> = [];
  failCreate = false;
  cancelAnswer: 'cancelled' | 'not_cancellable' = 'cancelled';

  constructor() {
    super(signer, WEBHOOK_SECRET);
  }

  /** Same key → same intent, as Stripe's idempotency keys guarantee. */
  static intentId(key: string) {
    return `pi_test${createHash('sha256').update(key).digest('hex').slice(0, 20)}`;
  }

  override createPayment(request: CreatePaymentRequest): Promise<CreatedPayment> {
    this.created.push(request);
    if (this.failCreate)
      return Promise.reject(new GatewayError('Stripe create payment failed: api_error', true));
    const id = FakeStripeGateway.intentId(request.idempotencyKey);
    return Promise.resolve({
      gatewayPaymentId: id,
      clientSecret: `${id}_secret_test`,
      amount: request.amount,
    });
  }

  override cancelPayment(id: string, key: string): Promise<'cancelled' | 'not_cancellable'> {
    this.cancelled.push({ id, key });
    return Promise.resolve(this.cancelAnswer);
  }

  override refund(request: RefundRequest): Promise<CreatedRefund> {
    this.refunds.push(request);
    return Promise.resolve({ gatewayRefundId: `re_test_${request.refundId}`, status: 'succeeded' });
  }
}

/** Charges a fixed tax and keeps a record, like Stripe Tax but local. */
class FakeTax implements TaxCalculator {
  static TAX = 1_234;
  calculations = 0;
  recorded: Array<{ reference: string; orderId: string }> = [];
  /** When set, every calculation fails with it (provider outage, bad address). */
  failWith: Error | null = null;
  calculate(request: TaxRequest): Promise<TaxResult> {
    if (this.failWith) return Promise.reject(this.failWith);
    this.calculations += 1;
    return Promise.resolve({
      tax: money(FakeTax.TAX, request.currency),
      provider: 'stripe',
      reference: `taxcalc_test_${RUN_TOKEN}_${this.calculations}`,
    });
  }
  recordTransaction(input: { reference: string; orderId: string }): Promise<string> {
    this.recorded.push(input);
    return Promise.resolve(`tax_txn_${input.orderId}`);
  }
}

let h: Harness;
let gateway: FakeStripeGateway;
let tax: FakeTax;
let availability: AvailabilityService;
let checkouts: CheckoutService;
let payments: PaymentsService;
let dispatcher: JobDispatcherService;
let events: DomainEventsService;
let sessions: SessionService;
let rateId: string;

beforeAll(async () => {
  gateway = new FakeStripeGateway();
  tax = new FakeTax();
  h = await createHarness({
    override: (builder) =>
      builder
        .overrideProvider(PAYMENT_GATEWAY)
        .useValue(gateway)
        .overrideProvider(TAX_CALCULATOR)
        .useValue(tax),
  });
  await resetTestRedis(h.redis);
  availability = h.app.get(AvailabilityService);
  checkouts = h.app.get(CheckoutService);
  payments = h.app.get(PaymentsService);
  dispatcher = h.app.get(JobDispatcherService);
  events = h.app.get(DomainEventsService);
  sessions = h.app.get(SessionService);
  rateId = (await ensureTestRate(h.prisma)).id;
});

beforeEach(async () => {
  await resetTestRedis(h.redis);
  gateway.failCreate = false;
  gateway.cancelAnswer = 'cancelled';
  tax.failWith = null;
});

afterAll(async () => {
  await h.close();
});

const api = () => http(h.app);

function cartCookie(res: Response): string | null {
  const cookies = (res.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
  const found = cookies.find((c) => c.startsWith('pgah_cart=') && !c.startsWith('pgah_cart=;'));
  return found ? found.split(';')[0]! : null;
}

let keyCounter = 0;
const newKey = () => `m6-${RUN_TOKEN}-${(keyCounter += 1)}-abcdefgh`;

interface Placed {
  cookie: string;
  checkoutId: string;
  orderId: string;
  orderNumber: number;
  totalMinor: number;
}

/** A guest buys `quantity` of `item`: cart → checkout → order (PENDING, stock held). */
async function placedOrder(item: Sellable, quantity: number): Promise<Placed> {
  const added = await api()
    .post('/api/v1/carts/current/lines')
    .send({ variantId: item.variantId, quantity })
    .expect(200);
  const cookie = cartCookie(added)!;
  const started = await api().post('/api/v1/checkouts').set('Cookie', cookie).expect(200);
  const checkoutId = started.body.checkout.id as string;
  const ready = await api()
    .patch(`/api/v1/checkouts/${checkoutId}`)
    .set('Cookie', cookie)
    .send({ email: 'pay@example.test', shippingAddress: ADDRESS, shippingRateId: rateId })
    .expect(200);
  const total = ready.body.checkout.totalMinor as number;
  const placed = await api()
    .post(`/api/v1/checkouts/${checkoutId}/orders`)
    .set('Cookie', cookie)
    .set('Idempotency-Key', newKey())
    .send({ expectedTotalMinor: total })
    .expect(201);
  return {
    cookie,
    checkoutId,
    orderId: placed.body.order.id as string,
    orderNumber: placed.body.order.orderNumber as number,
    totalMinor: total,
  };
}

function createPayment(placed: Pick<Placed, 'cookie' | 'checkoutId'>, body: object = {}) {
  return api()
    .post(`/api/v1/checkouts/${placed.checkoutId}/payment`)
    .set('Cookie', placed.cookie)
    .send(body);
}

/** Places an order and opens its payment. */
async function payableOrder(item: Sellable, quantity: number) {
  const placed = await placedOrder(item, quantity);
  const res = await createPayment(placed).expect(200);
  return {
    ...placed,
    paymentId: res.body.payment.id as string,
    intentId: FakeStripeGateway.intentId(`order-payment:${placed.orderId}`),
  };
}

let eventCounter = 0;
const newEventId = () => `evt_${RUN_TOKEN.replace(/-/g, '_')}_${(eventCounter += 1)}`;

function intentEvent(
  type: string,
  intent: { id: string; orderId: string; amount: number; received?: number; currency?: string },
  eventId = newEventId(),
) {
  return JSON.stringify({
    id: eventId,
    object: 'event',
    type,
    data: {
      object: {
        id: intent.id,
        object: 'payment_intent',
        amount: intent.amount,
        amount_received:
          intent.received ?? (type === 'payment_intent.succeeded' ? intent.amount : 0),
        currency: intent.currency ?? 'usd',
        metadata: { order_id: intent.orderId },
        last_payment_error:
          type === 'payment_intent.payment_failed'
            ? { code: 'card_declined', decline_code: 'insufficient_funds' }
            : null,
      },
    },
  });
}

function succeeded(
  order: { intentId: string; orderId: string; totalMinor: number },
  eventId?: string,
) {
  return intentEvent(
    'payment_intent.succeeded',
    { id: order.intentId, orderId: order.orderId, amount: order.totalMinor },
    eventId,
  );
}

function sendWebhook(
  payload: string,
  signature: string | null = signer.webhooks.generateTestHeaderString({
    payload,
    secret: WEBHOOK_SECRET,
  }),
) {
  const req = api().post('/api/v1/webhooks/stripe').set('Content-Type', 'application/json');
  if (signature !== null) req.set('Stripe-Signature', signature);
  return req.send(payload);
}

/** on_hand must equal the sum of the level's ledger deltas, always. */
async function ledgerSum(item: Sellable, locationIndex = 0) {
  const sum = await h.prisma.inventoryLedgerEntry.aggregate({
    where: { inventoryItemId: item.inventoryItemId, locationId: item.locations[locationIndex]!.id },
    _sum: { delta: true },
  });
  return sum._sum.delta ?? 0;
}

function collect(names: DomainEventName[]) {
  const seen: DomainEvent[] = [];
  const offs = names.map((name) => events.on(name, (e) => seen.push(e)));
  return { seen, off: () => offs.forEach((off) => off()) };
}

function countQueries<T>(run: () => Promise<T>): Promise<{ n: number; result: T }> {
  let n = 0;
  const off = h.prisma.onQuery((e) => {
    if (!/^\s*(BEGIN|COMMIT|ROLLBACK|DEALLOCATE)/i.test(e.query)) n += 1;
  });
  return run().then(
    (result) => {
      off();
      return { n, result };
    },
    (err: unknown) => {
      off();
      throw err;
    },
  );
}

// ---------------------------------------------------------------------------

describe('creating a payment', () => {
  it('charges the order total (tax included) from the server, once, however often asked', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [8], priceMinor: 20_000 });
    const placed = await placedOrder(item, 4);
    const order = await h.prisma.order.findUniqueOrThrow({ where: { id: placed.orderId } });
    expect(order.taxMinor).toBe(FakeTax.TAX);
    expect(order.taxProvider).toBe('stripe');
    expect(order.taxReference).toMatch(/^taxcalc_test_/);
    expect(order.totalMinor).toBe(80_000 + 1_500 + FakeTax.TAX);

    const before = gateway.created.length;
    const first = await createPayment(placed).expect(200);
    const second = await createPayment(placed).expect(200);
    expect(first.body.payment).toMatchObject({
      orderId: placed.orderId,
      gateway: 'stripe',
      status: 'PENDING',
      amountMinor: order.totalMinor,
      currency: 'USD',
    });
    expect(first.body.clientSecret).toMatch(/_secret_/);
    expect(second.body.payment.id).toBe(first.body.payment.id);

    const sent = gateway.created.slice(before);
    expect(sent).toHaveLength(2);
    for (const request of sent) {
      expect(request.amount).toEqual(money(order.totalMinor, 'USD'));
      expect(request.idempotencyKey).toBe(`order-payment:${placed.orderId}`);
      expect(request.taxReference).toBe(order.taxReference);
    }
    expect(await h.prisma.payment.count({ where: { orderId: placed.orderId } })).toBe(1);
  });

  it('refuses any client-sent amount, currency or order id (tampered request → 400, nothing created)', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const placed = await placedOrder(item, 4);
    const before = gateway.created.length;
    for (const body of [
      { amountMinor: 1 },
      { amount: 1 },
      { currency: 'JPY' },
      { orderId: 'someone-else' },
      { totalMinor: 0 },
    ]) {
      await createPayment(placed, body).expect(400);
    }
    expect(gateway.created.length).toBe(before);
    expect(await h.prisma.payment.count({ where: { orderId: placed.orderId } })).toBe(0);
  });

  it('only the checkout owner can pay; no order yet → 409; provider down → 502', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [8] });
    const placed = await placedOrder(item, 4);
    const other = await api()
      .post('/api/v1/carts/current/lines')
      .send({ variantId: item.variantId, quantity: 1 })
      .expect(200);
    await createPayment({ cookie: cartCookie(other)!, checkoutId: placed.checkoutId }).expect(404);
    await createPayment({ cookie: '', checkoutId: placed.checkoutId }).expect(404);
    const { cookie: customerCookie } = await createCustomer(h.prisma, sessions);
    await createPayment({ cookie: customerCookie!, checkoutId: placed.checkoutId }).expect(404);

    const started = await api()
      .post('/api/v1/checkouts')
      .set('Cookie', cartCookie(other)!)
      .expect(200);
    const notPlaced = await createPayment({
      cookie: cartCookie(other)!,
      checkoutId: started.body.checkout.id as string,
    }).expect(409);
    expect(notPlaced.body.code).toBe('ORDER_NOT_PLACED');

    gateway.failCreate = true;
    const down = await createPayment(placed).expect(502);
    expect(down.body.code).toBe('PAYMENT_PROVIDER_ERROR');
    expect(JSON.stringify(down.body)).not.toMatch(/secret/i);
  });

  it('refuses to open a payment after the window, or for a paid order', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [8] });
    const late = await placedOrder(item, 4);
    await h.prisma.order.update({
      where: { id: late.orderId },
      data: { placedAt: new Date(Date.now() - 61 * 60_000) },
    });
    expect((await createPayment(late).expect(409)).body.code).toBe('ORDER_NOT_PAYABLE');

    const paid = await payableOrder(item, 4);
    await sendWebhook(succeeded(paid)).expect(200);
    expect((await createPayment(paid).expect(409)).body.code).toBe('ORDER_ALREADY_PAID');
  });
});

describe('payment succeeded', () => {
  it('order → PAID; reservations COMMITTED; reserved and on_hand fall together via one SALE row', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [10] });
    const order = await payableOrder(item, 4);
    const levelId = item.locations[0]!.levelId;
    expect(await reservedState(h.prisma, levelId)).toEqual({
      onHand: 10,
      reserved: 4,
      activeSum: 4,
    });

    const { seen, off } = collect(['order.paid', 'payment.succeeded', 'inventory.changed']);
    const res = await sendWebhook(succeeded(order)).expect(200);
    off();
    expect(res.body).toEqual({ received: true, outcome: 'paid' });

    const row = await h.prisma.order.findUniqueOrThrow({ where: { id: order.orderId } });
    expect(row.status).toBe('PAID');
    expect(row.paidAt).not.toBeNull();
    expect(
      (await h.prisma.payment.findUniqueOrThrow({ where: { id: order.paymentId } })).status,
    ).toBe('CAPTURED');
    const reservations = await h.prisma.inventoryReservation.findMany({
      where: { orderId: order.orderId },
    });
    expect(reservations.map((r) => r.status)).toEqual(['COMMITTED']);
    expect(reservations[0]!.committedAt).not.toBeNull();

    expect(await reservedState(h.prisma, levelId)).toEqual({
      onHand: 6,
      reserved: 0,
      activeSum: 0,
    });
    const sales = await h.prisma.inventoryLedgerEntry.findMany({
      where: { orderId: order.orderId },
    });
    expect(sales).toHaveLength(1);
    expect(sales[0]).toMatchObject({
      reason: 'SALE',
      delta: -4,
      onHandAfter: 6,
      variantId: item.variantId,
    });
    expect(await ledgerSum(item)).toBe(6);

    expect(seen.map((e) => e.name).sort()).toEqual([
      'inventory.changed',
      'order.paid',
      'payment.succeeded',
    ]);
    expect(seen.find((e) => e.name === 'inventory.changed')!.payload).toMatchObject({
      reason: 'sale',
      beforeOnHand: 10,
      afterOnHand: 6,
      orderId: order.orderId,
    });

    // Available stock did not move: the units were already held.
    await availability.refresh({ variantIds: [item.variantId] });
    const snapshot = (await availability.forVariants([item.variantId])).get(item.variantId);
    expect(snapshot!.availableQuantity).toBe(6);
  });

  it('a split hold commits at both warehouses, one SALE row each', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [3, 3] });
    const order = await payableOrder(item, 4);
    await sendWebhook(succeeded(order)).expect(200);
    const sales = await h.prisma.inventoryLedgerEntry.findMany({
      where: { orderId: order.orderId },
    });
    expect(sales.map((s) => s.delta).reduce((a, b) => a + b, 0)).toBe(-4);
    expect(sales).toHaveLength(2);
    for (const [i] of item.locations.entries()) {
      const state = await reservedState(h.prisma, item.locations[i]!.levelId);
      expect(state.reserved).toBe(0);
      expect(state.onHand).toBe(await ledgerSum(item, i));
    }
  });

  it('a replayed event is a no-op (200, nothing changes)', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [8] });
    const order = await payableOrder(item, 4);
    const payload = succeeded(order);
    await sendWebhook(payload).expect(200);
    const ledgerBefore = await h.prisma.inventoryLedgerEntry.count({
      where: { orderId: order.orderId },
    });

    const { seen, off } = collect(['order.paid', 'inventory.changed']);
    const replay = await sendWebhook(payload).expect(200);
    off();
    expect(replay.body.outcome).toBe('replayed');
    expect(seen).toEqual([]);
    expect(await h.prisma.inventoryLedgerEntry.count({ where: { orderId: order.orderId } })).toBe(
      ledgerBefore,
    );
    expect(await reservedState(h.prisma, item.locations[0]!.levelId)).toEqual({
      onHand: 4,
      reserved: 0,
      activeSum: 0,
    });
    const recorded = await h.prisma.paymentWebhookEvent.findMany({
      where: { gatewayPaymentId: order.intentId },
    });
    expect(recorded.map((r) => r.outcome)).toEqual(['paid']);
  });

  it('exactly once under concurrent duplicates: same event ×6 and a second event id for the same payment', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [8] });
    const order = await payableOrder(item, 4);
    const eventId = newEventId();
    const payload = succeeded(order, eventId);
    const results = await Promise.all([
      ...Array.from({ length: 6 }, () => sendWebhook(payload)),
      sendWebhook(succeeded(order)), // different event id, same payment
      payments.processEvent({
        kind: 'payment_succeeded',
        eventId,
        type: 'payment_intent.succeeded',
        gatewayPaymentId: order.intentId,
        orderId: order.orderId,
        amountReceived: money(order.totalMinor),
      }),
    ]);
    const outcomes = results.map((r) =>
      'body' in r ? (r.body as { outcome: string }).outcome : r.outcome,
    );
    expect(outcomes.filter((o) => o === 'paid')).toHaveLength(1);
    expect(outcomes.filter((o) => o === 'replayed')).toHaveLength(6);
    expect(outcomes.filter((o) => o === 'already_processed')).toHaveLength(1);

    expect(await h.prisma.inventoryLedgerEntry.count({ where: { orderId: order.orderId } })).toBe(
      1,
    );
    expect(await reservedState(h.prisma, item.locations[0]!.levelId)).toEqual({
      onHand: 4,
      reserved: 0,
      activeSum: 0,
    });
    expect(await ledgerSum(item)).toBe(4);
  });

  it('a wrong amount never pays the order: captured money is refunded through the reconcile job', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [8] });
    const order = await payableOrder(item, 4);
    const { seen, off } = collect(['payment.amount_mismatch', 'refund.requested', 'order.paid']);
    const res = await sendWebhook(
      intentEvent('payment_intent.succeeded', {
        id: order.intentId,
        orderId: order.orderId,
        amount: 100,
        received: 100,
      }),
    ).expect(200);
    off();
    expect(res.body.outcome).toBe('amount_mismatch');
    expect(seen.map((e) => e.name).sort()).toEqual(['payment.amount_mismatch', 'refund.requested']);
    expect((await h.prisma.order.findUniqueOrThrow({ where: { id: order.orderId } })).status).toBe(
      'PENDING',
    );
    // Stock is still held for the order (the sweep cancels it if never paid properly).
    expect(await reservedState(h.prisma, item.locations[0]!.levelId)).toEqual({
      onHand: 8,
      reserved: 4,
      activeSum: 4,
    });
    expect(await h.prisma.inventoryLedgerEntry.count({ where: { orderId: order.orderId } })).toBe(
      0,
    );

    const refund = await h.prisma.refund.findFirstOrThrow({ where: { orderId: order.orderId } });
    expect(refund).toMatchObject({
      status: 'PENDING',
      amountMinor: 100,
      reason: 'amount_mismatch',
    });

    await dispatcher.dispatch('payments.reconcile', {});
    const sent = gateway.refunds.find((r) => r.refundId === refund.id)!;
    expect(sent).toMatchObject({
      gatewayPaymentId: order.intentId,
      amount: money(100),
      idempotencyKey: `refund:${refund.id}`,
    });
    expect((await h.prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe(
      'SUCCEEDED',
    );
    expect(
      (await h.prisma.payment.findUniqueOrThrow({ where: { id: order.paymentId } })).status,
    ).toBe('REFUNDED');

    // Reconcile again: nothing is refunded twice.
    const count = gateway.refunds.length;
    await payments.reconcile();
    expect(gateway.refunds.length).toBe(count);
  });

  it('an intent this system did not create is acknowledged and ignored', async () => {
    const res = await sendWebhook(
      intentEvent('payment_intent.succeeded', {
        id: 'pi_foreign123',
        orderId: 'nope',
        amount: 500,
      }),
    ).expect(200);
    expect(res.body.outcome).toBe('unknown_payment');
    // …including one that claims a real order id but isn't that order's payment.
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const order = await payableOrder(item, 4);
    const forged = await sendWebhook(
      intentEvent('payment_intent.succeeded', {
        id: 'pi_forged123',
        orderId: order.orderId,
        amount: order.totalMinor,
      }),
    ).expect(200);
    expect(forged.body.outcome).toBe('unknown_payment');
    expect((await h.prisma.order.findUniqueOrThrow({ where: { id: order.orderId } })).status).toBe(
      'PENDING',
    );
  });

  it('commits the tax calculation with the provider after payment, once', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const order = await payableOrder(item, 4);
    await sendWebhook(succeeded(order)).expect(200);
    await payments.reconcile();
    await payments.reconcile();
    const row = await h.prisma.order.findUniqueOrThrow({ where: { id: order.orderId } });
    expect(row.taxTransactionReference).toBe(`tax_txn_${order.orderId}`);
    expect(tax.recorded.filter((r) => r.orderId === order.orderId)).toEqual([
      { reference: row.taxReference!, orderId: order.orderId, orderNumber: order.orderNumber },
    ]);
  });
});

describe('tax provider failures at checkout', () => {
  async function readyCheckout(item: Sellable) {
    const added = await api()
      .post('/api/v1/carts/current/lines')
      .send({ variantId: item.variantId, quantity: 4 })
      .expect(200);
    const cookie = cartCookie(added)!;
    const started = await api().post('/api/v1/checkouts').set('Cookie', cookie).expect(200);
    return { cookie, checkoutId: started.body.checkout.id as string };
  }

  it('an outage leaves the checkout viewable (no total) and refuses the order with 503, holding nothing new', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const { cookie, checkoutId } = await readyCheckout(item);
    tax.failWith = new Error('Stripe Tax timed out');
    const ready = await api()
      .patch(`/api/v1/checkouts/${checkoutId}`)
      .set('Cookie', cookie)
      .send({ email: 'pay@example.test', shippingAddress: ADDRESS, shippingRateId: rateId })
      .expect(200);
    expect(ready.body.checkout).toMatchObject({
      taxMinor: null,
      totalMinor: null,
      taxError: 'TAX_UNAVAILABLE',
    });
    await api().get(`/api/v1/checkouts/${checkoutId}`).set('Cookie', cookie).expect(200);

    const refused = await api()
      .post(`/api/v1/checkouts/${checkoutId}/orders`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', newKey())
      .send({ expectedTotalMinor: 81_500 })
      .expect(503);
    expect(refused.body.code).toBe('TAX_UNAVAILABLE');
    const unplaced = await h.prisma.checkout.findUniqueOrThrow({ where: { id: checkoutId } });
    expect(unplaced.orderId).toBeNull();

    // Back up: the same checkout prices and places normally.
    tax.failWith = null;
    const view = await api().get(`/api/v1/checkouts/${checkoutId}`).set('Cookie', cookie);
    expect(view.body.checkout.taxError).toBeNull();
    await api()
      .post(`/api/v1/checkouts/${checkoutId}/orders`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', newKey())
      .send({ expectedTotalMinor: view.body.checkout.totalMinor })
      .expect(201);
  });

  it('an address the provider cannot tax is the shopper’s to fix: 422 TAX_ADDRESS_INVALID', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const { cookie, checkoutId } = await readyCheckout(item);
    tax.failWith = new TaxAddressError();
    const ready = await api()
      .patch(`/api/v1/checkouts/${checkoutId}`)
      .set('Cookie', cookie)
      .send({ email: 'pay@example.test', shippingAddress: ADDRESS, shippingRateId: rateId })
      .expect(200);
    expect(ready.body.checkout.taxError).toBe('TAX_ADDRESS_INVALID');
    const refused = await api()
      .post(`/api/v1/checkouts/${checkoutId}/orders`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', newKey())
      .send({ expectedTotalMinor: 81_500 })
      .expect(422);
    expect(refused.body.code).toBe('TAX_ADDRESS_INVALID');
  });
});

describe('database invariants', () => {
  it('a SALE ledger row must name its order, and a committed reservation its commit time', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const location = item.locations[0]!;
    await expect(
      h.prisma.inventoryLedgerEntry.create({
        data: {
          inventoryItemId: item.inventoryItemId,
          variantId: item.variantId,
          sku: item.sku,
          locationId: location.id,
          locationCode: location.code,
          delta: -4,
          onHandAfter: 0,
          reason: 'SALE',
          actorType: 'SYSTEM',
          actorEmail: 'system:test',
        },
      }),
    ).rejects.toThrow(/order_rows_have_order/);

    const order = await payableOrder(item, 4);
    await expect(
      h.prisma.inventoryReservation.updateMany({
        where: { orderId: order.orderId },
        data: { status: 'COMMITTED' },
      }),
    ).rejects.toThrow(/committed_consistent/);
    await expect(
      h.prisma.order.update({ where: { id: order.orderId }, data: { status: 'PAID' } }),
    ).rejects.toThrow(/paid_at_consistent/);
  });
});

describe('webhook authenticity', () => {
  it('rejects bad, missing, foreign and stale signatures, and bodies changed after signing — nothing recorded', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const order = await payableOrder(item, 4);
    const eventId = newEventId();
    const payload = succeeded(order, eventId);

    await sendWebhook(payload, null).expect(400);
    await sendWebhook(payload, 't=1,v1=deadbeef').expect(400);
    await sendWebhook(
      payload,
      signer.webhooks.generateTestHeaderString({ payload, secret: 'whsec_attacker' }),
    ).expect(400);
    await sendWebhook(
      payload,
      signer.webhooks.generateTestHeaderString({
        payload,
        secret: WEBHOOK_SECRET,
        timestamp: Math.floor(Date.now() / 1000) - 3600,
      }),
    ).expect(400);
    const signedOriginal = signer.webhooks.generateTestHeaderString({
      payload,
      secret: WEBHOOK_SECRET,
    });
    await sendWebhook(
      payload.replace(`"amount_received":${order.totalMinor}`, '"amount_received":1'),
      signedOriginal,
    ).expect(400);

    expect(await h.prisma.paymentWebhookEvent.count({ where: { eventId } })).toBe(0);
    expect((await h.prisma.order.findUniqueOrThrow({ where: { id: order.orderId } })).status).toBe(
      'PENDING',
    );
  });

  it('404 for a gateway that does not exist; 400 for a verified event of the wrong shape', async () => {
    const payload = intentEvent('payment_intent.succeeded', {
      id: 'pi_x1',
      orderId: 'o',
      amount: 1,
    });
    await api()
      .post('/api/v1/webhooks/paypal')
      .set('Content-Type', 'application/json')
      .send(payload)
      .expect(404);
    const malformed = JSON.stringify({
      id: newEventId(),
      type: 'payment_intent.succeeded',
      data: { object: { id: 'pi_x1', object: 'payment_intent', amount: 'lots' } },
    });
    await sendWebhook(malformed).expect(400);
  });
});

describe('failure and cancellation', () => {
  it('a declined attempt keeps the order and its stock: the shopper can try another card', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const order = await payableOrder(item, 4);
    const { seen, off } = collect(['payment.failed']);
    const res = await sendWebhook(
      intentEvent('payment_intent.payment_failed', {
        id: order.intentId,
        orderId: order.orderId,
        amount: order.totalMinor,
      }),
    ).expect(200);
    off();
    expect(res.body.outcome).toBe('failed_attempt');
    expect(seen[0]!.payload).toMatchObject({
      orderId: order.orderId,
      failureCode: 'insufficient_funds',
    });
    expect((await h.prisma.order.findUniqueOrThrow({ where: { id: order.orderId } })).status).toBe(
      'PENDING',
    );
    expect(await reservedState(h.prisma, item.locations[0]!.levelId)).toEqual({
      onHand: 4,
      reserved: 4,
      activeSum: 4,
    });

    // …and then succeeds.
    expect((await sendWebhook(succeeded(order)).expect(200)).body.outcome).toBe('paid');
  });

  it('a cancelled intent cancels the order and releases its stock', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const order = await payableOrder(item, 4);
    const { seen, off } = collect(['order.cancelled', 'inventory.released', 'payment.voided']);
    const res = await sendWebhook(
      intentEvent('payment_intent.canceled', {
        id: order.intentId,
        orderId: order.orderId,
        amount: order.totalMinor,
      }),
    ).expect(200);
    off();
    expect(res.body.outcome).toBe('cancelled');
    expect((await h.prisma.order.findUniqueOrThrow({ where: { id: order.orderId } })).status).toBe(
      'CANCELLED',
    );
    expect(
      (await h.prisma.payment.findUniqueOrThrow({ where: { id: order.paymentId } })).status,
    ).toBe('VOIDED');
    expect(await reservedState(h.prisma, item.locations[0]!.levelId)).toEqual({
      onHand: 4,
      reserved: 0,
      activeSum: 0,
    });
    const released = await h.prisma.inventoryReservation.findMany({
      where: { orderId: order.orderId },
    });
    expect(released.map((r) => [r.status, r.releaseReason])).toEqual([
      ['RELEASED', 'payment_canceled'],
    ]);
    expect(seen.map((e) => e.name).sort()).toEqual([
      'inventory.released',
      'order.cancelled',
      'payment.voided',
    ]);
    expect(seen.find((e) => e.name === 'order.cancelled')!.payload).toMatchObject({
      reason: 'payment_canceled',
    });
  });

  it('the reconcile job cancels the open payment of an order the sweep cancelled', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const order = await payableOrder(item, 4);
    await h.prisma.order.update({
      where: { id: order.orderId },
      data: { placedAt: new Date(Date.now() - 61 * 60_000) },
    });
    await checkouts.expireReservations();

    gateway.cancelAnswer = 'not_cancellable'; // e.g. the shopper is mid-3DS: leave it to its webhook
    await payments.reconcile();
    expect(
      (await h.prisma.payment.findUniqueOrThrow({ where: { id: order.paymentId } })).status,
    ).toBe('PENDING');

    gateway.cancelAnswer = 'cancelled';
    await payments.reconcile();
    expect(gateway.cancelled).toContainEqual({
      id: order.intentId,
      key: `cancel-payment:${order.paymentId}`,
    });
    expect(
      (await h.prisma.payment.findUniqueOrThrow({ where: { id: order.paymentId } })).status,
    ).toBe('VOIDED');
  });
});

describe('late payment (the order was cancelled for non-payment)', () => {
  async function cancelledBySweep(item: Sellable, quantity: number) {
    const order = await payableOrder(item, quantity);
    await h.prisma.order.update({
      where: { id: order.orderId },
      data: { placedAt: new Date(Date.now() - 61 * 60_000) },
    });
    await checkouts.expireReservations();
    expect((await h.prisma.order.findUniqueOrThrow({ where: { id: order.orderId } })).status).toBe(
      'CANCELLED',
    );
    return order;
  }

  it('stock still there: re-held and sold, order PAID (late)', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [6] });
    const order = await cancelledBySweep(item, 4);
    expect(await reservedState(h.prisma, item.locations[0]!.levelId)).toEqual({
      onHand: 6,
      reserved: 0,
      activeSum: 0,
    });

    const { seen, off } = collect(['order.paid']);
    const res = await sendWebhook(succeeded(order)).expect(200);
    off();
    expect(res.body.outcome).toBe('late_paid');
    expect(seen[0]!.payload).toMatchObject({ orderId: order.orderId, late: true });
    expect((await h.prisma.order.findUniqueOrThrow({ where: { id: order.orderId } })).status).toBe(
      'PAID',
    );
    expect(await reservedState(h.prisma, item.locations[0]!.levelId)).toEqual({
      onHand: 2,
      reserved: 0,
      activeSum: 0,
    });
    expect(await ledgerSum(item)).toBe(2);
    const statuses = await h.prisma.inventoryReservation.findMany({
      where: { orderId: order.orderId },
      orderBy: { createdAt: 'asc' },
    });
    expect(statuses.map((r) => r.status)).toEqual(['RELEASED', 'COMMITTED']);
    expect(await h.prisma.refund.count({ where: { orderId: order.orderId } })).toBe(0);
  });

  it('stock gone: refunded in full, order stays CANCELLED, no stock moves', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const order = await cancelledBySweep(item, 4);
    // Another shopper holds the last set now.
    const rival = await placedOrder(item, 4);
    expect((await reservedState(h.prisma, item.locations[0]!.levelId)).reserved).toBe(4);

    const res = await sendWebhook(succeeded(order)).expect(200);
    expect(res.body.outcome).toBe('late_refund');
    expect((await h.prisma.order.findUniqueOrThrow({ where: { id: order.orderId } })).status).toBe(
      'CANCELLED',
    );
    expect(await reservedState(h.prisma, item.locations[0]!.levelId)).toEqual({
      onHand: 4,
      reserved: 4,
      activeSum: 4,
    });
    expect(await h.prisma.inventoryLedgerEntry.count({ where: { orderId: order.orderId } })).toBe(
      0,
    );
    const refund = await h.prisma.refund.findFirstOrThrow({ where: { orderId: order.orderId } });
    expect(refund).toMatchObject({
      amountMinor: order.totalMinor,
      reason: 'late_payment_out_of_stock',
    });

    await payments.reconcile();
    expect(gateway.refunds.some((r) => r.refundId === refund.id)).toBe(true);
    expect((await h.prisma.refund.findUniqueOrThrow({ where: { id: refund.id } })).status).toBe(
      'SUCCEEDED',
    );
    // The rival's hold is untouched.
    expect((await h.prisma.order.findUniqueOrThrow({ where: { id: rival.orderId } })).status).toBe(
      'PENDING',
    );
  });

  it("a refund's later status arrives by webhook and is matched by our refund id", async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const order = await cancelledBySweep(item, 4);
    await placedOrder(item, 4);
    await sendWebhook(succeeded(order)).expect(200);
    const refund = await h.prisma.refund.findFirstOrThrow({ where: { orderId: order.orderId } });

    // Before reconcile saved the gateway id, the provider reports the refund failed.
    const res = await sendWebhook(
      JSON.stringify({
        id: newEventId(),
        object: 'event',
        type: 'refund.failed',
        data: {
          object: {
            id: `re_test_${refund.id}`,
            object: 'refund',
            status: 'failed',
            payment_intent: order.intentId,
            metadata: { refund_id: refund.id },
          },
        },
      }),
    ).expect(200);
    expect(res.body.outcome).toBe('refund_updated');
    const settled = await h.prisma.refund.findUniqueOrThrow({ where: { id: refund.id } });
    expect(settled).toMatchObject({ status: 'FAILED', gatewayRefundId: `re_test_${refund.id}` });
    // A final status is not resent by reconcile.
    const count = gateway.refunds.length;
    await payments.reconcile();
    expect(gateway.refunds.length).toBe(count);
  });
});

describe('admin: payment records', () => {
  it('needs payment:read — FULFILLMENT and customers are refused, STAFF may look', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const order = await payableOrder(item, 4);
    await api().get('/api/v1/payments').expect(401);
    await api().get(`/api/v1/payments/${order.paymentId}`).expect(401);
    const { cookie: customer } = await createCustomer(h.prisma, sessions);
    await api().get('/api/v1/payments').set('Cookie', customer!).expect(401);

    const fulfillment = await createAdmin(h.prisma, 'FULFILLMENT');
    const fCookie = await loginAdmin(h.app, fulfillment.email);
    await api().get('/api/v1/payments').set('Cookie', fCookie).expect(403);
    await api().get(`/api/v1/payments/${order.paymentId}`).set('Cookie', fCookie).expect(403);

    const staff = await createAdmin(h.prisma, 'STAFF');
    const sCookie = await loginAdmin(h.app, staff.email);
    const list = await api()
      .get(`/api/v1/payments?orderId=${order.orderId}`)
      .set('Cookie', sCookie)
      .expect(200);
    expect(list.body.items.map((p: { id: string }) => p.id)).toEqual([order.paymentId]);
    await sendWebhook(succeeded(order)).expect(200);
    const detail = await api()
      .get(`/api/v1/payments/${order.paymentId}`)
      .set('Cookie', sCookie)
      .expect(200);
    expect(detail.body).toMatchObject({ status: 'CAPTURED', order: { status: 'PAID' } });
    expect(detail.body.webhookEvents.map((e: { outcome: string }) => e.outcome)).toEqual(['paid']);
    expect(JSON.stringify(detail.body)).not.toMatch(/secret/i);

    await api().get('/api/v1/payments?amountMinor=1').set('Cookie', sCookie).expect(400);
  });

  it('list and detail run a fixed number of queries (no N+1)', async () => {
    const owner = await createAdmin(h.prisma, 'OWNER');
    const cookie = await loginAdmin(h.app, owner.email);
    const item = await createSellable(h.prisma, availability, { stock: [40] });
    const one = await payableOrder(item, 4);
    await sendWebhook(succeeded(one)).expect(200);

    const list = async (perPage: number) =>
      countQueries(() =>
        api().get(`/api/v1/payments?perPage=${perPage}`).set('Cookie', cookie).expect(200),
      );
    const small = await list(1);
    for (let i = 0; i < 4; i += 1) {
      const more = await payableOrder(item, 4);
      await sendWebhook(succeeded(more)).expect(200);
    }
    const large = await list(5);
    expect(large.result.body.items.length).toBe(5);
    expect(large.n).toBe(small.n);

    const detail = (id: string) =>
      countQueries(() => api().get(`/api/v1/payments/${id}`).set('Cookie', cookie).expect(200));
    const a = await detail(one.paymentId);
    const b = await detail(large.result.body.items[0].id as string);
    expect(b.n).toBe(a.n);
  });
});
