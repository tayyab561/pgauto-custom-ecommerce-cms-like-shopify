import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type DomainEvent, type DomainEventName } from '@pgautohub/shared';
import {
  createAdmin,
  createHarness,
  http,
  loginAdmin,
  resetTestRedis,
  RUN_TOKEN,
  TEST_PASSWORD,
  uniqueEmail,
  type Harness,
} from '../../test/harness';
import {
  ADDRESS,
  createCustomer,
  createSellable,
  ensureTestRate,
  type Sellable,
} from '../../test/checkout-fixtures';
import {
  cartCookie,
  FakeMailer,
  FakeStripeGateway,
  FakeTax,
  newEventId,
  signature,
  stripeEvent,
  succeededEvent,
} from '../../test/payment-fixtures';
import { DomainEventsService } from '../common/domain-events.service';
import { SessionService } from '../auth/session.service';
import { AvailabilityService } from '../inventory/availability.service';
import { TAX_CALCULATOR } from '../checkout/tax';
import { PAYMENT_GATEWAY } from '../payments/payment-gateway';
import { PaymentsService } from '../payments/payments.service';
import { MAILER, MailerError } from '../email/mailer';
import { EmailService, MAX_EMAIL_ATTEMPTS } from '../email/email.service';
import { queueEmail } from '../email/email-outbox';
import { orderStatusToken } from '../email/email-config';

/**
 * M7 exit criteria: order.paid creates per-warehouse shipments and queues the
 * confirmation and supplier emails exactly once; fulfilment moves the order
 * PAID → PARTIALLY_FULFILLED → FULFILLED with carrier and tracking; admin and
 * customer order views (authz, constant query counts); staff refunds, full
 * and partial, through the reconcile job with tax reversals; dashboard
 * refunds and disputes from webhooks; cancellation with restock; discount
 * codes with usage limits and the $0.50 minimum; the email outbox; password
 * reset and email verification.
 *
 * No network: gateway, tax and mailer are faked at their interfaces; webhooks
 * go through the real StripeGateway signature check.
 */

let h: Harness;
let gateway: FakeStripeGateway;
let tax: FakeTax;
let mailer: FakeMailer;
let availability: AvailabilityService;
let payments: PaymentsService;
let email: EmailService;
let events: DomainEventsService;
let sessions: SessionService;
let rateId: string;
let owner: { cookie: string };
let admin: { cookie: string };
let staff: { cookie: string };
let fulfillment: { cookie: string };

beforeAll(async () => {
  gateway = new FakeStripeGateway();
  tax = new FakeTax();
  mailer = new FakeMailer();
  h = await createHarness({
    override: (builder) =>
      builder
        .overrideProvider(PAYMENT_GATEWAY)
        .useValue(gateway)
        .overrideProvider(TAX_CALCULATOR)
        .useValue(tax)
        .overrideProvider(MAILER)
        .useValue(mailer),
  });
  await resetTestRedis(h.redis);
  availability = h.app.get(AvailabilityService);
  payments = h.app.get(PaymentsService);
  email = h.app.get(EmailService);
  events = h.app.get(DomainEventsService);
  sessions = h.app.get(SessionService);
  rateId = (await ensureTestRate(h.prisma)).id;
  const login = async (role: 'OWNER' | 'ADMIN' | 'STAFF' | 'FULFILLMENT') => ({
    cookie: await loginAdmin(h.app, (await createAdmin(h.prisma, role)).email),
  });
  owner = await login('OWNER');
  admin = await login('ADMIN');
  staff = await login('STAFF');
  fulfillment = await login('FULFILLMENT');
});

beforeEach(async () => {
  // Admin sessions live in Redis: clear only the rate-limit keys between tests.
  const keys = await h.redis.client.keys('ratelimit:*');
  if (keys.length) await h.redis.client.del(...keys);
  tax.taxMinor = 1_234;
  gateway.refundStatus = 'succeeded';
  mailer.failWith = null;
  delete process.env.STORE_ALERT_EMAIL;
});

afterAll(async () => {
  delete process.env.STORE_ALERT_EMAIL;
  await h.close();
});

const api = () => http(h.app);

let keyCounter = 0;
const newKey = () => `m7-${RUN_TOKEN}-${(keyCounter += 1)}-abcdefgh`;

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
  // supertest's request is a thenable without .finally: wrap it in a real promise.
  return Promise.resolve(run())
    .finally(off)
    .then((result) => ({ n, result }));
}

function sendWebhook(payload: string) {
  return api()
    .post('/api/v1/webhooks/stripe')
    .set('Content-Type', 'application/json')
    .set('Stripe-Signature', signature(payload))
    .send(payload);
}

interface Ready {
  cookie: string;
  checkoutId: string;
  totalMinor: number;
  body: Record<string, unknown>;
}

/** Cart → checkout with email, address and rate (and a code, when given). Not placed. */
async function readyCheckout(
  item: Sellable,
  quantity: number,
  options: { cookie?: string; discountCode?: string; shippingRateId?: string } = {},
): Promise<Ready> {
  const add = api().post('/api/v1/carts/current/lines');
  if (options.cookie) add.set('Cookie', options.cookie);
  const added = await add.send({ variantId: item.variantId, quantity }).expect(200);
  const cookie = options.cookie ?? cartCookie(added)!;
  const started = await api().post('/api/v1/checkouts').set('Cookie', cookie).expect(200);
  const checkoutId = started.body.checkout.id as string;
  const ready = await api()
    .patch(`/api/v1/checkouts/${checkoutId}`)
    .set('Cookie', cookie)
    .send({
      email: 'buyer@example.test',
      shippingAddress: ADDRESS,
      shippingRateId: options.shippingRateId ?? rateId,
      ...(options.discountCode ? { discountCode: options.discountCode } : {}),
    })
    .expect(200);
  return {
    cookie,
    checkoutId,
    totalMinor: ready.body.checkout.totalMinor as number,
    body: ready.body.checkout as Record<string, unknown>,
  };
}

function placeOrder(ready: Ready) {
  return api()
    .post(`/api/v1/checkouts/${ready.checkoutId}/orders`)
    .set('Cookie', ready.cookie)
    .set('Idempotency-Key', newKey())
    .send({ expectedTotalMinor: ready.totalMinor });
}

interface Paid {
  cookie: string;
  orderId: string;
  orderNumber: number;
  totalMinor: number;
  intentId: string;
  paymentId: string;
}

/** Places an order, opens its payment (not yet paid). */
async function payableOrder(
  item: Sellable,
  quantity: number,
  options: Parameters<typeof readyCheckout>[2] = {},
): Promise<Paid> {
  const ready = await readyCheckout(item, quantity, options);
  const placed = await placeOrder(ready).expect(201);
  const orderId = placed.body.order.id as string;
  const payment = await api()
    .post(`/api/v1/checkouts/${ready.checkoutId}/payment`)
    .set('Cookie', ready.cookie)
    .send({})
    .expect(200);
  return {
    cookie: ready.cookie,
    orderId,
    orderNumber: placed.body.order.orderNumber as number,
    totalMinor: placed.body.order.totalMinor as number,
    intentId: FakeStripeGateway.intentId(`order-payment:${orderId}`),
    paymentId: payment.body.payment.id as string,
  };
}

/** …and pays it with a signed payment_intent.succeeded webhook. */
async function paidOrder(
  item: Sellable,
  quantity: number,
  options: Parameters<typeof readyCheckout>[2] = {},
): Promise<Paid> {
  const order = await payableOrder(item, quantity, options);
  const res = await sendWebhook(succeededEvent(order)).expect(200);
  expect(res.body.outcome).toBe('paid');
  return order;
}

async function supplierFor(locationId: string, contactEmail: string | null) {
  const token = `${RUN_TOKEN}-${(keyCounter += 1)}`;
  const supplier = await h.prisma.supplier.create({
    data: { code: `M7-SUP-${token}`, name: `Dropship ${token}`, contactEmail },
  });
  await h.prisma.location.update({ where: { id: locationId }, data: { supplierId: supplier.id } });
  return supplier;
}

const order = (id: string) => h.prisma.order.findUniqueOrThrow({ where: { id } });

async function ledgerSum(item: Sellable, i = 0) {
  const sum = await h.prisma.inventoryLedgerEntry.aggregate({
    where: { inventoryItemId: item.inventoryItemId, locationId: item.locations[i]!.id },
    _sum: { delta: true },
  });
  return sum._sum.delta ?? 0;
}

const onHand = async (item: Sellable, i = 0) =>
  (await h.prisma.inventoryLevel.findUniqueOrThrow({ where: { id: item.locations[i]!.levelId } }))
    .onHand;

/** Delivers every due outbox row (older runs leave some): the mailer must be working. */
async function drainOutbox() {
  for (let i = 0; i < 200; i += 1) {
    const r = await email.sendDue();
    if (r.sent + r.retried + r.failed === 0) return;
  }
}

// ---------------------------------------------------------------------------

describe('order.paid', () => {
  it('creates one shipment per warehouse and queues the confirmation and one supplier work order, exactly once', async () => {
    const item = await createSellable(h.prisma, availability, {
      stock: [2, 2],
      priceMinor: 25_000,
    });
    const dropship = await supplierFor(item.locations[0]!.id, `orders-${RUN_TOKEN}@supplier.test`);
    await h.prisma.supplierProduct.create({
      data: { supplierId: dropship.id, variantId: item.variantId, supplierSku: `RS-${RUN_TOKEN}` },
    });
    const pending = await payableOrder(item, 4);
    const { seen, off } = collect(['shipment.created', 'email.queued']);
    const eventId = newEventId();
    await sendWebhook(succeededEvent(pending, eventId)).expect(200);
    off();

    const shipments = await h.prisma.shipment.findMany({
      where: { orderId: pending.orderId },
      include: { lines: true },
      orderBy: { createdAt: 'asc' },
    });
    expect(shipments).toHaveLength(2);
    expect(shipments.every((s) => s.status === 'PENDING')).toBe(true);
    expect(shipments.map((s) => s.lines.reduce((n, l) => n + l.quantity, 0))).toEqual([2, 2]);
    expect(shipments.find((s) => s.locationId === item.locations[0]!.id)!.supplierId).toBe(
      dropship.id,
    );
    expect(shipments.find((s) => s.locationId === item.locations[1]!.id)!.supplierId).toBeNull();
    expect(seen.filter((e) => e.name === 'shipment.created')).toHaveLength(2);

    const outbox = await h.prisma.emailOutbox.findMany({
      where: { orderId: pending.orderId },
      orderBy: { kind: 'asc' },
    });
    expect(outbox.map((e) => e.kind)).toEqual(['order_confirmation', 'supplier_order']);
    const [confirmation, workOrder] = outbox;
    expect(confirmation).toMatchObject({ toAddress: 'buyer@example.test', status: 'PENDING' });
    expect(confirmation!.textBody).toContain(`#${pending.orderNumber}`);
    expect(confirmation!.textBody).toContain(orderStatusToken(pending.orderId));
    expect(workOrder!.toAddress).toBe(`orders-${RUN_TOKEN}@supplier.test`);
    expect(workOrder!.textBody).toContain(`RS-${RUN_TOKEN}`);
    expect(workOrder!.textBody).toContain(ADDRESS.line1);
    // A work order carries no prices.
    expect(workOrder!.textBody).not.toMatch(/\$|250\.00|USD/);
    expect(seen.filter((e) => e.name === 'email.queued')).toHaveLength(2);

    // Redelivered, and a different event for the same payment: nothing new.
    await sendWebhook(succeededEvent(pending, eventId)).expect(200);
    await sendWebhook(succeededEvent(pending)).expect(200);
    expect(await h.prisma.shipment.count({ where: { orderId: pending.orderId } })).toBe(2);
    expect(await h.prisma.emailOutbox.count({ where: { orderId: pending.orderId } })).toBe(2);
  });

  it('a supplier with no contact address gets a shipment but no email', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const silent = await supplierFor(item.locations[0]!.id, null);
    const paid = await paidOrder(item, 4);
    const shipments = await h.prisma.shipment.findMany({ where: { orderId: paid.orderId } });
    expect(shipments.map((s) => s.supplierId)).toEqual([silent.id]);
    const kinds = await h.prisma.emailOutbox.findMany({
      where: { orderId: paid.orderId },
      select: { kind: true },
    });
    expect(kinds.map((k) => k.kind)).toEqual(['order_confirmation']);
  });
});

describe('fulfilment', () => {
  it('PAID → PARTIALLY_FULFILLED → FULFILLED with carrier and tracking; delivered after shipped', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [2, 2] });
    const paid = await paidOrder(item, 4);
    const detail = await api()
      .get(`/api/v1/orders/${paid.orderId}`)
      .set('Cookie', fulfillment.cookie)
      .expect(200);
    const [first, second] = detail.body.shipments as Array<{ id: string }>;
    const ship = (
      id: string,
      body: object = { carrier: 'UPS', trackingNumber: '1Z999AA10123456784' },
    ) =>
      api()
        .post(`/api/v1/orders/${paid.orderId}/shipments/${id}/ship`)
        .set('Cookie', fulfillment.cookie)
        .send(body);

    await ship(first!.id, { carrier: 'UPS', trackingNumber: '<script>' }).expect(400);
    await ship(first!.id, { carrier: 'UPS', trackingNumber: '1Z999AA1', extra: 1 }).expect(400);
    // STAFF has no order:fulfill.
    await api()
      .post(`/api/v1/orders/${paid.orderId}/shipments/${first!.id}/ship`)
      .set('Cookie', staff.cookie)
      .send({ carrier: 'UPS', trackingNumber: '1Z999AA10123456784' })
      .expect(403);

    const { seen, off } = collect(['shipment.shipped', 'order.status_changed']);
    await ship(first!.id).expect(200);
    expect((await order(paid.orderId)).status).toBe('PARTIALLY_FULFILLED');
    await ship(first!.id).expect(409);
    await api()
      .post(`/api/v1/orders/${paid.orderId}/shipments/${second!.id}/deliver`)
      .set('Cookie', fulfillment.cookie)
      .send({})
      .expect(409);
    await ship(second!.id, { carrier: 'FedEx', trackingNumber: '7489 1234 5678' }).expect(200);
    off();
    const done = await order(paid.orderId);
    expect(done.status).toBe('FULFILLED');
    expect(done.fulfilledAt).toBeInstanceOf(Date);
    expect(seen.filter((e) => e.name === 'shipment.shipped')).toHaveLength(2);
    expect(
      seen
        .filter((e) => e.name === 'order.status_changed')
        .map((e) => (e.payload as { to: string }).to),
    ).toEqual(['PARTIALLY_FULFILLED', 'FULFILLED']);

    const shipped = await h.prisma.shipment.findUniqueOrThrow({ where: { id: second!.id } });
    expect(shipped).toMatchObject({
      status: 'SHIPPED',
      carrier: 'FedEx',
      trackingNumber: '7489 1234 5678',
    });
    expect(
      await h.prisma.emailOutbox.count({
        where: { orderId: paid.orderId, kind: 'shipment_shipped' },
      }),
    ).toBe(2);

    await api()
      .post(`/api/v1/orders/${paid.orderId}/shipments/${second!.id}/deliver`)
      .set('Cookie', fulfillment.cookie)
      .send({})
      .expect(200);
    expect((await h.prisma.shipment.findUniqueOrThrow({ where: { id: second!.id } })).status).toBe(
      'DELIVERED',
    );
    expect(
      await h.prisma.auditLog.count({
        where: {
          subjectType: 'order',
          subjectId: paid.orderId,
          action: { startsWith: 'shipment.' },
        },
      }),
    ).toBe(3);
  });

  it('untracked lines are left unassigned for a manual shipment, never over-assigned', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [0], tracked: false });
    const pending = await payableOrder(item, 4);
    const lineId = (
      await h.prisma.orderLine.findFirstOrThrow({ where: { orderId: pending.orderId } })
    ).id;
    const create = (quantity: number) =>
      api()
        .post(`/api/v1/orders/${pending.orderId}/shipments`)
        .set('Cookie', fulfillment.cookie)
        .send({ lines: [{ orderLineId: lineId, quantity }] });
    // Not paid yet.
    await create(4).expect(409);
    await sendWebhook(succeededEvent(pending)).expect(200);
    expect(await h.prisma.shipment.count({ where: { orderId: pending.orderId } })).toBe(0);

    const before = await api()
      .get(`/api/v1/orders/${pending.orderId}`)
      .set('Cookie', fulfillment.cookie)
      .expect(200);
    expect(before.body.lines[0]).toMatchObject({ unassignedQuantity: 4, shippedQuantity: 0 });
    const over = await create(5).expect(422);
    expect(over.body.code).toBe('QUANTITY_EXCEEDS_UNASSIGNED');
    await create(3).expect(201);
    await create(2).expect(422);
    await create(1).expect(201);
    const after = await api()
      .get(`/api/v1/orders/${pending.orderId}`)
      .set('Cookie', fulfillment.cookie)
      .expect(200);
    expect(after.body.lines[0].unassignedQuantity).toBe(0);
    expect(after.body.shipments).toHaveLength(2);
  });
});

describe('admin order views', () => {
  it('order:read for list and detail; money only with payment:read', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const paid = await paidOrder(item, 4);
    await api().get('/api/v1/orders').expect(401);
    const { cookie: customer } = await createCustomer(h.prisma, sessions);
    await api().get(`/api/v1/orders/${paid.orderId}`).set('Cookie', customer!).expect(401);

    const asFulfillment = await api()
      .get(`/api/v1/orders/${paid.orderId}`)
      .set('Cookie', fulfillment.cookie)
      .expect(200);
    expect(asFulfillment.body.shippingAddress).toMatchObject({ line1: ADDRESS.line1 });
    expect(asFulfillment.body).not.toHaveProperty('payments');
    expect(asFulfillment.body).not.toHaveProperty('refunds');
    expect(asFulfillment.body).not.toHaveProperty('refundedMinor');
    const fList = await api()
      .get(`/api/v1/orders?q=%23${paid.orderNumber}`)
      .set('Cookie', fulfillment.cookie)
      .expect(200);
    expect(fList.body.items.map((o: { id: string }) => o.id)).toEqual([paid.orderId]);
    expect(fList.body.items[0]).not.toHaveProperty('refundedMinor');

    const asStaff = await api()
      .get(`/api/v1/orders/${paid.orderId}`)
      .set('Cookie', staff.cookie)
      .expect(200);
    expect(asStaff.body.payments.map((p: { id: string }) => p.id)).toEqual([paid.paymentId]);
    expect(asStaff.body.refundedMinor).toBe(0);
    expect(asStaff.body.emails.map((e: { kind: string }) => e.kind)).toEqual([
      'order_confirmation',
    ]);
    expect(JSON.stringify(asStaff.body)).not.toMatch(/secret/i);

    await api().get('/api/v1/orders?status=NOPE').set('Cookie', staff.cookie).expect(400);
    await api().get('/api/v1/orders/does-not-exist').set('Cookie', staff.cookie).expect(404);
  });

  it('list and detail run a fixed number of queries (no N+1)', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [12, 12] });
    const list = (perPage: number) =>
      countQueries(() =>
        api()
          .get(`/api/v1/orders?status=PAID&perPage=${perPage}`)
          .set('Cookie', owner.cookie)
          .expect(200),
      );
    const one = await paidOrder(item, 4);
    const small = await list(1);
    for (let i = 0; i < 4; i += 1) await paidOrder(item, 4);
    const large = await list(5);
    expect(large.result.body.items).toHaveLength(5);
    expect(large.n).toBe(small.n);

    const detail = (id: string) =>
      countQueries(() => api().get(`/api/v1/orders/${id}`).set('Cookie', owner.cookie).expect(200));
    const split = await createSellable(h.prisma, availability, { stock: [4, 4] });
    const eight = await paidOrder(split, 8); // spans both warehouses: two shipments
    const a = await detail(one.orderId);
    const b = await detail(eight.orderId);
    expect(b.result.body.shipments.length).toBeGreaterThan(a.result.body.shipments.length);
    expect(b.n).toBe(a.n);
  });
});

describe('customer order views', () => {
  it('history shows only the customer’s own orders, with fixed query counts; others are 404', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [40] });
    const me = await createCustomer(h.prisma, sessions);
    const other = await createCustomer(h.prisma, sessions);
    const mine = await paidOrder(item, 4, { cookie: me.cookie! });
    const theirs = await paidOrder(item, 4, { cookie: other.cookie! });

    await api().get('/api/v1/account/orders').expect(401);
    await api().get('/api/v1/account/orders').set('Cookie', staff.cookie).expect(401);
    const list = (perPage: number) =>
      countQueries(() =>
        api()
          .get(`/api/v1/account/orders?perPage=${perPage}`)
          .set('Cookie', me.cookie!)
          .expect(200),
      );
    const small = await list(1);
    expect(small.result.body.items.map((o: { id: string }) => o.id)).toEqual([mine.orderId]);
    await paidOrder(item, 4, { cookie: me.cookie! });
    await paidOrder(item, 4, { cookie: me.cookie! });
    const large = await list(5);
    expect(large.result.body.items).toHaveLength(3);
    expect(large.n).toBe(small.n);
    expect(large.result.body.items.map((o: { id: string }) => o.id)).not.toContain(theirs.orderId);

    const detail = await api()
      .get(`/api/v1/account/orders/${mine.orderId}`)
      .set('Cookie', me.cookie!)
      .expect(200);
    expect(detail.body).toMatchObject({ id: mine.orderId, status: 'PAID' });
    expect(JSON.stringify(detail.body)).not.toMatch(/supplier|gatewayPaymentId|location/);
    await api()
      .get(`/api/v1/account/orders/${theirs.orderId}`)
      .set('Cookie', me.cookie!)
      .expect(404);
  });

  it('the status-page link works with its token only', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const paid = await paidOrder(item, 4);
    const token = orderStatusToken(paid.orderId);
    const res = await api().get(`/api/v1/order-status/${paid.orderId}/${token}`).expect(200);
    expect(res.body).toMatchObject({ orderNumber: paid.orderNumber, status: 'PAID' });

    const forged = `${token.slice(0, -2)}${token.endsWith('AA') ? 'BB' : 'AA'}`;
    await api().get(`/api/v1/order-status/${paid.orderId}/${forged}`).expect(404);
    await api().get(`/api/v1/order-status/someone-else/${token}`).expect(404);
    await api().get(`/api/v1/order-status/${paid.orderId}/short`).expect(400);
  });
});

describe('staff refunds', () => {
  const refund = (orderId: string, cookie: string, body: object, key: string | null = newKey()) => {
    const req = api().post(`/api/v1/orders/${orderId}/refunds`).set('Cookie', cookie);
    if (key !== null) req.set('Idempotency-Key', key);
    return req.send(body);
  };

  it('partial, then the rest: money moves only in the reconcile job, tax is reversed by the refunded amount', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const paid = await paidOrder(item, 4);
    await payments.reconcile(); // records the Stripe Tax transaction
    expect((await order(paid.orderId)).taxTransactionReference).toBe(`tax_txn_${paid.orderId}`);

    const sentBefore = gateway.refunds.length;
    const first = await refund(paid.orderId, admin.cookie, {
      amountMinor: 5_000,
      reason: 'damaged',
      note: 'one wheel scuffed',
    }).expect(201);
    expect(first.body).toMatchObject({
      replayed: false,
      refund: { status: 'PENDING', kind: 'STAFF', amountMinor: 5_000 },
    });
    // No gateway call in the request.
    expect(gateway.refunds.length).toBe(sentBefore);

    await payments.reconcile();
    const sent = gateway.refunds.find((r) => r.refundId === first.body.refund.id)!;
    expect(sent).toMatchObject({
      gatewayPaymentId: paid.intentId,
      idempotencyKey: `refund:${first.body.refund.id}`,
      amount: { amountMinor: 5_000, currency: 'USD' },
    });
    const settled = await h.prisma.refund.findUniqueOrThrow({
      where: { id: first.body.refund.id },
    });
    expect(settled).toMatchObject({
      status: 'SUCCEEDED',
      taxReversalReference: `tax_rev_${settled.id}`,
    });
    expect(tax.reversals.find((r) => r.refundId === settled.id)).toMatchObject({
      mode: 'partial',
      amount: { amountMinor: 5_000 },
      transactionReference: `tax_txn_${paid.orderId}`,
    });
    expect(
      (await h.prisma.payment.findUniqueOrThrow({ where: { id: paid.paymentId } })).status,
    ).toBe('PARTIALLY_REFUNDED');
    expect((await order(paid.orderId)).status).toBe('PAID');
    expect(
      await h.prisma.emailOutbox.count({ where: { orderId: paid.orderId, kind: 'refund_issued' } }),
    ).toBe(1);

    const rest = await refund(paid.orderId, admin.cookie, {
      amountMinor: paid.totalMinor - 5_000,
      reason: 'customer_request',
    }).expect(201);
    await payments.reconcile();
    expect(
      (await h.prisma.payment.findUniqueOrThrow({ where: { id: paid.paymentId } })).status,
    ).toBe('REFUNDED');
    expect((await order(paid.orderId)).status).toBe('REFUNDED');
    expect(tax.reversals.find((r) => r.refundId === rest.body.refund.id)!.mode).toBe('partial');

    // Nothing more is refundable, and nothing is sent twice.
    const over = await refund(paid.orderId, admin.cookie, {
      amountMinor: 1,
      reason: 'other',
    }).expect(422);
    expect(over.body).toMatchObject({ code: 'REFUND_EXCEEDS_REFUNDABLE', refundableMinor: 0 });
    const count = gateway.refunds.length;
    const reversals = tax.reversals.length;
    await payments.reconcile();
    expect(gateway.refunds.length).toBe(count);
    expect(tax.reversals.length).toBe(reversals);
    expect(
      await h.prisma.auditLog.count({
        where: { subjectId: paid.orderId, action: 'order.refund_requested' },
      }),
    ).toBe(2);
  });

  it('one refund of the whole order reverses its tax in full', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const paid = await paidOrder(item, 4);
    await payments.reconcile();
    const res = await refund(paid.orderId, owner.cookie, {
      amountMinor: paid.totalMinor,
      reason: 'not_delivered',
    }).expect(201);
    await payments.reconcile();
    expect(tax.reversals.find((r) => r.refundId === res.body.refund.id)!.mode).toBe('full');
    expect((await order(paid.orderId)).status).toBe('REFUNDED');
  });

  it('refuses tampered amounts and bodies; the server decides currency and payment', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const paid = await paidOrder(item, 4);
    const tooMuch = await refund(paid.orderId, admin.cookie, {
      amountMinor: paid.totalMinor + 1,
      reason: 'other',
    }).expect(422);
    expect(tooMuch.body).toMatchObject({
      code: 'REFUND_EXCEEDS_REFUNDABLE',
      refundableMinor: paid.totalMinor,
    });
    for (const body of [
      { amountMinor: 0, reason: 'other' },
      { amountMinor: -100, reason: 'other' },
      { amountMinor: 10.5, reason: 'other' },
      { amountMinor: '100', reason: 'other' },
      { amountMinor: 100, reason: 'because' },
      { amountMinor: 100, reason: 'other', currency: 'EUR' },
      { amountMinor: 100, reason: 'other', paymentId: 'pay_x' },
      { amountMinor: 100, reason: 'other', refundableMinor: 999_999 },
    ]) {
      await refund(paid.orderId, admin.cookie, body).expect(400);
    }
    await refund(paid.orderId, admin.cookie, { amountMinor: 100, reason: 'other' }, null).expect(
      400,
    );
    expect(await h.prisma.refund.count({ where: { orderId: paid.orderId } })).toBe(0);
  });

  it('Idempotency-Key: a replay returns the first refund; reuse with another body is 409; concurrent refunds never exceed what was paid', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const paid = await paidOrder(item, 4);
    const key = newKey();
    const body = { amountMinor: 1_000, reason: 'price_adjustment' };
    const first = await refund(paid.orderId, admin.cookie, body, key).expect(201);
    const again = await refund(paid.orderId, admin.cookie, body, key).expect(201);
    expect(again.body).toMatchObject({ replayed: true, refund: { id: first.body.refund.id } });
    const reused = await refund(
      paid.orderId,
      admin.cookie,
      { ...body, amountMinor: 2_000 },
      key,
    ).expect(409);
    expect(reused.body.code).toBe('IDEMPOTENCY_KEY_REUSED');

    const remaining = paid.totalMinor - 1_000;
    const share = Math.floor(remaining * 0.6);
    const results = await Promise.all([
      refund(paid.orderId, admin.cookie, { amountMinor: share, reason: 'other' }),
      refund(paid.orderId, owner.cookie, { amountMinor: share, reason: 'other' }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 422]);
    const total = await h.prisma.refund.aggregate({
      where: { orderId: paid.orderId },
      _sum: { amountMinor: true },
    });
    expect(total._sum.amountMinor).toBe(1_000 + share);
  });

  it('settling a refund takes the order lock before the payment, like staff refunds do (hardening 3)', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const paid = await paidOrder(item, 4);
    await payments.reconcile(); // records the tax transaction: the order row is left alone below
    await refund(paid.orderId, admin.cookie, { amountMinor: 500, reason: 'other' }).expect(201);

    // Hold the order lock the way a staff refund or cancellation does, let the
    // reconcile job start settling the refund, then ask for the payment lock
    // (a staff refund's second step). If settling had locked the payment
    // before the order, this would be the deadlock: NOWAIT reports it instead.
    let settling: Promise<unknown> | undefined;
    await h.prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM orders WHERE id = ${paid.orderId} FOR UPDATE`;
        const [holder] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
        const pid = holder!.pid;
        settling = payments.reconcile();
        for (let i = 0; i < 200; i += 1) {
          const [blocked] = await tx.$queryRaw<Array<{ n: number }>>`
            SELECT count(*)::int AS n FROM pg_stat_activity
            WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
          if (blocked!.n > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        await tx.$queryRaw`SELECT id FROM payments WHERE id = ${paid.paymentId} FOR UPDATE NOWAIT`;
      },
      { timeout: 20_000 },
    );
    await settling;
    const settled = await h.prisma.refund.findFirstOrThrow({ where: { orderId: paid.orderId } });
    expect(settled.status).toBe('SUCCEEDED');
  });

  it('needs order:refund — STAFF and FULFILLMENT are refused, customers are not admins; an unpaid order has nothing to refund', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [8] });
    const paid = await paidOrder(item, 4);
    const body = { amountMinor: 100, reason: 'other' };
    await refund(paid.orderId, staff.cookie, body).expect(403);
    await refund(paid.orderId, fulfillment.cookie, body).expect(403);
    const { cookie: customer } = await createCustomer(h.prisma, sessions);
    await refund(paid.orderId, customer!, body).expect(401);
    await api()
      .post(`/api/v1/orders/${paid.orderId}/cancel`)
      .set('Cookie', staff.cookie)
      .set('Idempotency-Key', newKey())
      .send({ reason: 'other' })
      .expect(403);
    expect(await h.prisma.refund.count({ where: { orderId: paid.orderId } })).toBe(0);

    const unpaid = await payableOrder(item, 4);
    const res = await refund(unpaid.orderId, admin.cookie, body).expect(409);
    expect(res.body.code).toBe('ORDER_NOT_PAID');
  });
});

describe('cancelling a paid order', () => {
  const cancel = (orderId: string, key = newKey()) =>
    api()
      .post(`/api/v1/orders/${orderId}/cancel`)
      .set('Cookie', admin.cookie)
      .set('Idempotency-Key', key)
      .send({ reason: 'customer_request' });

  it('cancels pending shipments, restocks what was sold (ledger agrees) and refunds everything', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [3, 3] });
    const paid = await paidOrder(item, 4);
    const soldOnHand = [await onHand(item, 0), await onHand(item, 1)];
    expect(soldOnHand[0]! + soldOnHand[1]!).toBe(2);

    const key = newKey();
    const res = await cancel(paid.orderId, key).expect(200);
    expect(res.body).toMatchObject({ replayed: false, order: { status: 'CANCELLED' } });
    expect(res.body.refunds).toEqual([
      expect.objectContaining({ amountMinor: paid.totalMinor, kind: 'STAFF', status: 'PENDING' }),
    ]);
    expect(await onHand(item, 0)).toBe(3);
    expect(await onHand(item, 1)).toBe(3);
    expect(await ledgerSum(item, 0)).toBe(3);
    expect(await ledgerSum(item, 1)).toBe(3);
    expect(
      await h.prisma.inventoryLedgerEntry.count({
        where: { orderId: paid.orderId, reason: 'RESTOCK' },
      }),
    ).toBe(2);
    const shipments = await h.prisma.shipment.findMany({ where: { orderId: paid.orderId } });
    expect(shipments.every((s) => s.status === 'CANCELLED' && s.cancelledAt)).toBe(true);

    // Replayed: nothing restocked or refunded twice.
    const again = await cancel(paid.orderId, key).expect(200);
    expect(again.body.replayed).toBe(true);
    expect(await onHand(item, 0)).toBe(3);
    expect(await h.prisma.refund.count({ where: { orderId: paid.orderId } })).toBe(1);

    await payments.reconcile();
    expect(
      (await h.prisma.refund.findFirstOrThrow({ where: { orderId: paid.orderId } })).status,
    ).toBe('SUCCEEDED');
    // A cancelled order stays CANCELLED once its refund settles.
    expect((await order(paid.orderId)).status).toBe('CANCELLED');
  });

  it('tells the supplier: an unsent work order is withdrawn, a sent one is followed by a cancellation (hardening 3)', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [8] });
    const address = `cancel-${RUN_TOKEN}@supplier.test`;
    await supplierFor(item.locations[0]!.id, address);

    // Cancelled before the outbox ran: the supplier never hears of it.
    const early = await paidOrder(item, 4);
    await cancel(early.orderId).expect(200);
    const earlyMail = await h.prisma.emailOutbox.findMany({
      where: { orderId: early.orderId, toAddress: address },
    });
    expect(earlyMail.map((m) => [m.kind, m.status])).toEqual([['supplier_order', 'FAILED']]);
    expect(earlyMail[0]!.lastError).toMatch(/Withdrawn/);
    expect(earlyMail[0]!.sentAt).toBeNull();

    // Cancelled after the work order went out: a cancellation follows it, once.
    const late = await paidOrder(item, 4);
    await drainOutbox();
    const key = newKey();
    await cancel(late.orderId, key).expect(200);
    await cancel(late.orderId, key).expect(200);
    const lateMail = await h.prisma.emailOutbox.findMany({
      where: { orderId: late.orderId, toAddress: address },
      orderBy: { createdAt: 'asc' },
    });
    expect(lateMail.map((m) => [m.kind, m.status])).toEqual([
      ['supplier_order', 'SENT'],
      ['supplier_order_cancelled', 'PENDING'],
    ]);
    expect(lateMail[1]!.textBody).toContain(`#${late.orderNumber}`);
    expect(lateMail[1]!.textBody).toMatch(/do not ship/);
    expect(lateMail[1]!.textBody).not.toMatch(/\$|USD/);
  });

  it('refuses once anything has shipped', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const paid = await paidOrder(item, 4);
    const shipment = await h.prisma.shipment.findFirstOrThrow({ where: { orderId: paid.orderId } });
    await api()
      .post(`/api/v1/orders/${paid.orderId}/shipments/${shipment.id}/ship`)
      .set('Cookie', fulfillment.cookie)
      .send({ carrier: 'UPS', trackingNumber: '1Z999AA10123456784' })
      .expect(200);
    const res = await cancel(paid.orderId).expect(409);
    expect(res.body.code).toBe('ORDER_ALREADY_SHIPPED');
    expect(await onHand(item)).toBe(0);
  });
});

describe('dashboard refunds and disputes (webhooks)', () => {
  it('records a refund made in the Stripe dashboard once, and its later updates match it', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const paid = await paidOrder(item, 4);
    const reId = `re_dash${RUN_TOKEN.replace(/-/g, '')}`;
    const refundObject = (status: string) => ({
      id: reId,
      object: 'refund',
      amount: 2_500,
      currency: 'usd',
      status,
      payment_intent: paid.intentId,
      metadata: {},
    });
    const eventId = newEventId();
    const created = await sendWebhook(
      stripeEvent('refund.created', refundObject('succeeded'), eventId),
    ).expect(200);
    expect(created.body.outcome).toBe('dashboard_refund');
    await sendWebhook(stripeEvent('refund.created', refundObject('succeeded'), eventId)).expect(
      200,
    );
    const updated = await sendWebhook(
      stripeEvent('refund.updated', refundObject('succeeded')),
    ).expect(200);
    expect(updated.body.outcome).toBe('refund_updated');

    const rows = await h.prisma.refund.findMany({ where: { orderId: paid.orderId } });
    expect(rows).toEqual([
      expect.objectContaining({
        kind: 'DASHBOARD',
        status: 'SUCCEEDED',
        amountMinor: 2_500,
        gatewayRefundId: reId,
        reason: 'dashboard',
        reversesTax: true,
      }),
    ]);
    expect(
      (await h.prisma.payment.findUniqueOrThrow({ where: { id: paid.paymentId } })).status,
    ).toBe('PARTIALLY_REFUNDED');
    // Staff can now refund only what is left.
    const res = await api()
      .post(`/api/v1/orders/${paid.orderId}/refunds`)
      .set('Cookie', admin.cookie)
      .set('Idempotency-Key', newKey())
      .send({ amountMinor: paid.totalMinor, reason: 'other' })
      .expect(422);
    expect(res.body.refundableMinor).toBe(paid.totalMinor - 2_500);
  });

  it('mirrors a dispute, alerts the operator once, and closes it', async () => {
    process.env.STORE_ALERT_EMAIL = `alerts-${RUN_TOKEN}@store.test`;
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const paid = await paidOrder(item, 4);
    const dpId = `dp_${RUN_TOKEN.replace(/-/g, '')}`;
    const dispute = (status: string) => ({
      id: dpId,
      object: 'dispute',
      amount: paid.totalMinor,
      currency: 'usd',
      reason: 'fraudulent',
      status,
      payment_intent: paid.intentId,
    });
    const eventId = newEventId();
    const opened = await sendWebhook(
      stripeEvent('charge.dispute.created', dispute('needs_response'), eventId),
    ).expect(200);
    expect(opened.body.outcome).toBe('dispute_recorded');
    await sendWebhook(
      stripeEvent('charge.dispute.created', dispute('needs_response'), eventId),
    ).expect(200);
    await sendWebhook(stripeEvent('charge.dispute.closed', dispute('lost'))).expect(200);

    const rows = await h.prisma.paymentDispute.findMany({ where: { orderId: paid.orderId } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'lost',
      amountMinor: paid.totalMinor,
      reason: 'fraudulent',
    });
    expect(rows[0]!.closedAt).toBeInstanceOf(Date);

    await expect
      .poll(() =>
        h.prisma.emailOutbox.count({ where: { dedupeKey: `dispute_opened:${rows[0]!.id}` } }),
      )
      .toBe(1);
    const detail = await api()
      .get(`/api/v1/orders/${paid.orderId}`)
      .set('Cookie', staff.cookie)
      .expect(200);
    expect(detail.body.disputes).toEqual([
      expect.objectContaining({ gatewayDisputeId: dpId, status: 'lost' }),
    ]);
    // A lost dispute is not turned into a refund row.
    expect(await h.prisma.refund.count({ where: { orderId: paid.orderId } })).toBe(0);

    const unknown = await sendWebhook(
      stripeEvent('charge.dispute.created', {
        ...dispute('needs_response'),
        id: 'dp_unknown1',
        payment_intent: 'pi_nope',
      }),
    ).expect(200);
    expect(unknown.body.outcome).toBe('unknown_payment');
  });
});

describe('discount codes', () => {
  let codeCounter = 0;
  const newCode = () =>
    `M7${RUN_TOKEN.replace(/[^A-Za-z0-9]/g, '')
      .toUpperCase()
      .slice(0, 20)}${(codeCounter += 1)}`;

  const createCode = (body: object, cookie = owner.cookie) =>
    api().post('/api/v1/discount-codes').set('Cookie', cookie).send(body);

  it('CRUD with authz: owner/admin write, staff read, fulfilment nothing; audited', async () => {
    const code = newCode();
    const created = await createCode({
      code: code.toLowerCase(),
      kind: 'PERCENTAGE',
      value: 1_000,
    }).expect(201);
    expect(created.body).toMatchObject({ code, kind: 'PERCENTAGE', value: 1_000, isActive: true });
    const dup = await createCode({ code, kind: 'FIXED', value: 500 }).expect(409);
    expect(dup.body.code).toBe('DISCOUNT_CODE_TAKEN');
    await createCode({ code: newCode(), kind: 'PERCENTAGE', value: 10_001 }).expect(400);
    await createCode({ code: 'x', kind: 'FIXED', value: 500 }).expect(400);
    await createCode({ code: newCode(), kind: 'FIXED', value: 500 }, staff.cookie).expect(403);

    const id = created.body.id as string;
    await api().get(`/api/v1/discount-codes/${id}`).set('Cookie', staff.cookie).expect(200);
    await api().get('/api/v1/discount-codes').set('Cookie', fulfillment.cookie).expect(403);
    await api()
      .patch(`/api/v1/discount-codes/${id}`)
      .set('Cookie', admin.cookie)
      .send({ kind: 'FIXED' })
      .expect(400);
    const updated = await api()
      .patch(`/api/v1/discount-codes/${id}`)
      .set('Cookie', admin.cookie)
      .send({ isActive: false })
      .expect(200);
    expect(updated.body.isActive).toBe(false);
    expect(
      await h.prisma.auditLog.count({ where: { subjectType: 'discount_code', subjectId: id } }),
    ).toBe(2);
  });

  it('applies at checkout off merchandise only; tax lines carry the discounted amounts; the order records the redemption', async () => {
    const code = newCode();
    await createCode({ code, kind: 'PERCENTAGE', value: 1_000 }).expect(201);
    const item = await createSellable(h.prisma, availability, { stock: [4], priceMinor: 25_000 });
    const before = tax.calculations;
    const ready = await readyCheckout(item, 4, { discountCode: code.toLowerCase() });
    expect(tax.calculations).toBeGreaterThan(before);
    expect(ready.body).toMatchObject({
      subtotalMinor: 100_000,
      discount: { code, amountMinor: 10_000 },
      discountError: null,
      shippingMinor: 1_500,
      totalMinor: 100_000 - 10_000 + 1_500 + 1_234,
      belowMinimum: false,
    });
    const placed = await placeOrder(ready).expect(201);
    const row = await order(placed.body.order.id as string);
    expect(row).toMatchObject({
      discountMinor: 10_000,
      discountCode: code,
      totalMinor: ready.totalMinor,
    });
    const redemption = await h.prisma.discountRedemption.findUniqueOrThrow({
      where: { orderId: row.id },
    });
    expect(redemption.amountMinor).toBe(10_000);
  });

  it('explains why a code does not apply', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4], priceMinor: 10_000 });
    const expired = newCode();
    await createCode({
      code: expired,
      kind: 'FIXED',
      value: 500,
      startsAt: new Date(Date.now() - 2 * 86_400_000).toISOString(),
      endsAt: new Date(Date.now() - 86_400_000).toISOString(),
    }).expect(201);
    const minimum = newCode();
    await createCode({
      code: minimum,
      kind: 'FIXED',
      value: 500,
      minSubtotalMinor: 100_000,
    }).expect(201);

    const ready = await readyCheckout(item, 4);
    const apply = (discountCode: string) =>
      api()
        .patch(`/api/v1/checkouts/${ready.checkoutId}`)
        .set('Cookie', ready.cookie)
        .send({ discountCode });
    expect((await apply('NOSUCHCODE').expect(422)).body).toMatchObject({
      code: 'DISCOUNT_INVALID',
      reason: 'INACTIVE',
    });
    expect((await apply(expired).expect(422)).body.reason).toBe('EXPIRED');
    expect((await apply(minimum).expect(422)).body.reason).toBe('MIN_SUBTOTAL');
    await apply('has space').expect(400);
  });

  it('a usage limit holds under concurrent orders', async () => {
    const code = newCode();
    await createCode({ code, kind: 'FIXED', value: 1_000, usageLimit: 1 }).expect(201);
    const item = await createSellable(h.prisma, availability, { stock: [8] });
    const a = await readyCheckout(item, 4, { discountCode: code });
    const b = await readyCheckout(item, 4, { discountCode: code });
    const results = await Promise.all([placeOrder(a), placeOrder(b)]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(results.find((r) => r.status === 409)!.body).toMatchObject({
      code: 'DISCOUNT_INVALID',
      reason: 'USAGE_LIMIT',
    });
    const id = (await h.prisma.discountCode.findUniqueOrThrow({ where: { code } })).id;
    expect(await h.prisma.discountRedemption.count({ where: { discountCodeId: id } })).toBe(1);
  });

  it('refuses an order below the $0.50 the payment provider can charge', async () => {
    tax.taxMinor = 0;
    const freeShipping = await h.prisma.shippingRate.create({
      data: {
        name: `Free ${RUN_TOKEN}-${(codeCounter += 1)}`,
        kind: 'FLAT',
        amountMinor: 1_500,
        freeOverMinor: 1,
        position: 99,
      },
    });
    try {
      const code = newCode();
      await createCode({ code, kind: 'PERCENTAGE', value: 10_000 }).expect(201);
      const item = await createSellable(h.prisma, availability, { stock: [4], priceMinor: 1_000 });
      const ready = await readyCheckout(item, 4, {
        discountCode: code,
        shippingRateId: freeShipping.id,
      });
      expect(ready.body).toMatchObject({ totalMinor: 0, belowMinimum: true, shippingMinor: 0 });
      const res = await placeOrder(ready).expect(422);
      expect(res.body).toMatchObject({ code: 'TOTAL_BELOW_MINIMUM', minimumMinor: 50 });
    } finally {
      await h.prisma.shippingRate.update({
        where: { id: freeShipping.id },
        data: { isActive: false },
      });
    }
  });
});

describe('email outbox delivery', () => {
  async function queued(options: { sensitive?: boolean } = {}) {
    const dedupeKey = `test:${RUN_TOKEN}:${(keyCounter += 1)}`;
    const id = await h.prisma.$transaction((tx) =>
      queueEmail(tx, {
        kind: 'alert',
        dedupeKey,
        to: 'someone@example.test',
        sensitive: options.sensitive ?? false,
        rendered: { subject: 'Hello', text: 'token: abc', html: '<p>token: abc</p>' },
      }),
    );
    return { id: id!, dedupeKey };
  }

  it('sends with the row’s dedupe key as idempotency key; a sensitive body is erased once sent', async () => {
    await drainOutbox();
    const plain = await queued();
    const secret = await queued({ sensitive: true });
    // The same dedupe key never queues a second row.
    const again = await h.prisma.$transaction((tx) =>
      queueEmail(tx, {
        kind: 'alert',
        dedupeKey: plain.dedupeKey,
        to: 'someone@example.test',
        rendered: { subject: 'x', text: 'x', html: 'x' },
      }),
    );
    expect(again).toBeNull();

    await drainOutbox();
    const sent = mailer.sent.find((m) => m.idempotencyKey === plain.dedupeKey)!;
    expect(sent).toMatchObject({ to: 'someone@example.test', subject: 'Hello' });
    const rows = await h.prisma.emailOutbox.findMany({
      where: { id: { in: [plain.id, secret.id] } },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    expect(byId.get(plain.id)).toMatchObject({
      status: 'SENT',
      textBody: 'token: abc',
      attempts: 1,
    });
    expect(byId.get(secret.id)).toMatchObject({ status: 'SENT', textBody: null, htmlBody: null });
    expect(byId.get(secret.id)!.providerMessageId).toMatch(/^msg_/);
  });

  it('backs off on a retryable failure, fails at once on a permanent one, and gives up after the last attempt', async () => {
    await drainOutbox();
    const retry = await queued();
    mailer.failWith = new MailerError('Resend answered 503', true);
    await email.sendDue();
    const backedOff = await h.prisma.emailOutbox.findUniqueOrThrow({ where: { id: retry.id } });
    expect(backedOff).toMatchObject({
      status: 'PENDING',
      attempts: 1,
      lastError: 'Resend answered 503',
    });
    expect(backedOff.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());

    await h.prisma.emailOutbox.update({
      where: { id: retry.id },
      data: { attempts: MAX_EMAIL_ATTEMPTS - 1, nextAttemptAt: new Date(Date.now() - 1000) },
    });
    await email.sendDue();
    expect((await h.prisma.emailOutbox.findUniqueOrThrow({ where: { id: retry.id } })).status).toBe(
      'FAILED',
    );

    const permanent = await queued();
    mailer.failWith = new MailerError('Resend answered 422', false);
    await email.sendDue();
    expect(
      await h.prisma.emailOutbox.findUniqueOrThrow({ where: { id: permanent.id } }),
    ).toMatchObject({
      status: 'FAILED',
      attempts: 1,
    });
  });

  it('turns a halted supplier sync into an operator alert when an address is set', async () => {
    const runId = `run-${RUN_TOKEN}-${(keyCounter += 1)}`;
    events.emit('sync.halted', {
      syncRunId: runId,
      supplierId: 'sup',
      anomalies: ['too many zeros'],
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(await h.prisma.emailOutbox.count({ where: { dedupeKey: `sync_halted:${runId}` } })).toBe(
      0,
    );

    process.env.STORE_ALERT_EMAIL = `alerts-${RUN_TOKEN}@store.test`;
    const second = `${runId}-b`;
    events.emit('sync.halted', {
      syncRunId: second,
      supplierId: 'sup',
      anomalies: ['too many zeros'],
    });
    await expect
      .poll(() =>
        h.prisma.emailOutbox.findUnique({ where: { dedupeKey: `sync_halted:${second}` } }),
      )
      .toMatchObject({ kind: 'alert', toAddress: `alerts-${RUN_TOKEN}@store.test` });
  });
});

describe('customer password reset and email verification', () => {
  const tokenIn = async (kind: string, to: string) => {
    const row = await h.prisma.emailOutbox.findFirstOrThrow({
      where: { kind, toAddress: to },
      orderBy: { createdAt: 'desc' },
    });
    expect(row.sensitive).toBe(true);
    return /#token=([A-Za-z0-9_-]{43})/.exec(row.textBody!)![1]!;
  };

  async function register() {
    const emailAddress = uniqueEmail('reset');
    const res = await api()
      .post('/api/v1/auth/customer/register')
      .send({ email: emailAddress, password: TEST_PASSWORD })
      .expect(201);
    const cookie = (res.headers['set-cookie'] as unknown as string[])
      .find((c) => c.startsWith('pgah_customer='))!
      .split(';')[0]!;
    return { email: emailAddress, cookie };
  }

  it('reset: silent for unknown emails, single-use, expires, and ends every session', async () => {
    const me = await register();
    await api()
      .post('/api/v1/auth/customer/password-reset/request')
      .send({ email: uniqueEmail('nobody') })
      .expect(202);
    await api()
      .post('/api/v1/auth/customer/password-reset/request')
      .send({ email: me.email })
      .expect(202);
    const stale = await tokenIn('password_reset', me.email);
    await api()
      .post('/api/v1/auth/customer/password-reset/request')
      .send({ email: me.email })
      .expect(202);
    const token = await tokenIn('password_reset', me.email);
    expect(token).not.toBe(stale);

    const confirm = (t: string, newPassword = 'a-brand-new-password-99') =>
      api().post('/api/v1/auth/customer/password-reset/confirm').send({ token: t, newPassword });
    // A newer request voids the older link.
    expect((await confirm(stale).expect(400)).body.code).toBe('TOKEN_INVALID');
    await confirm(token).expect(204);
    await confirm(token).expect(400);
    await api().get('/api/v1/account/orders').set('Cookie', me.cookie).expect(401);
    await api()
      .post('/api/v1/auth/customer/login')
      .send({ email: me.email, password: 'a-brand-new-password-99' })
      .expect(200);

    await api()
      .post('/api/v1/auth/customer/password-reset/request')
      .send({ email: me.email })
      .expect(202);
    const late = await tokenIn('password_reset', me.email);
    await h.prisma.customerToken.updateMany({
      where: { customer: { email: me.email }, usedAt: null },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await confirm(late).expect(400);
    // Only hashes are stored.
    const stored = await h.prisma.customerToken.findMany({
      where: { customer: { email: me.email } },
    });
    expect(stored.some((t) => t.tokenHash === late || t.tokenHash === token)).toBe(false);
  });

  it('verification: sent at registration, single-use, and a reset token can’t verify', async () => {
    const me = await register();
    const verify = await tokenIn('email_verification', me.email);
    await api()
      .post('/api/v1/auth/customer/password-reset/request')
      .send({ email: me.email })
      .expect(202);
    const reset = await tokenIn('password_reset', me.email);
    await api().post('/api/v1/auth/customer/verify-email').send({ token: reset }).expect(400);
    await api().post('/api/v1/auth/customer/verify-email').send({ token: verify }).expect(204);
    await api().post('/api/v1/auth/customer/verify-email').send({ token: verify }).expect(400);
    const customer = await h.prisma.customer.findUniqueOrThrow({ where: { email: me.email } });
    expect(customer.emailVerifiedAt).toBeInstanceOf(Date);
    await api().post('/api/v1/auth/customer/verify-email/resend').expect(401);
  });
});

describe('database invariants (M7)', () => {
  it('rejects rows that break the order, refund, shipment, ledger and outbox rules', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const paid = await paidOrder(item, 4);
    const location = item.locations[0]!;
    await expect(
      h.prisma.inventoryLedgerEntry.create({
        data: {
          inventoryItemId: item.inventoryItemId,
          variantId: item.variantId,
          sku: item.sku,
          locationId: location.id,
          locationCode: location.code,
          delta: 4,
          onHandAfter: 4,
          reason: 'RESTOCK',
          actorType: 'SYSTEM',
          actorEmail: 'system:test',
        },
      }),
    ).rejects.toThrow(/order_rows_have_order/);
    await expect(
      h.prisma.order.update({ where: { id: paid.orderId }, data: { discountMinor: 100 } }),
    ).rejects.toThrow(/orders_discount_has_code/);
    await expect(
      h.prisma.order.update({ where: { id: paid.orderId }, data: { status: 'CANCELLED' } }),
    ).rejects.toThrow(/cancelled_at_consistent/);
    await expect(
      h.prisma.order.update({ where: { id: paid.orderId }, data: { status: 'FULFILLED' } }),
    ).rejects.toThrow(/fulfilled_at_consistent/);
    await expect(
      h.prisma.refund.create({
        data: {
          orderId: paid.orderId,
          paymentId: paid.paymentId,
          kind: 'STAFF',
          amountMinor: 100,
          reason: 'other',
        },
      }),
    ).rejects.toThrow(/refunds_staff_attributed/);
    const shipment = await h.prisma.shipment.findFirstOrThrow({ where: { orderId: paid.orderId } });
    await expect(
      h.prisma.shipment.update({ where: { id: shipment.id }, data: { status: 'CANCELLED' } }),
    ).rejects.toThrow(/shipments_status_times/);
    const outbox = await h.prisma.emailOutbox.findFirstOrThrow({
      where: { orderId: paid.orderId },
    });
    await expect(
      h.prisma.emailOutbox.update({ where: { id: outbox.id }, data: { status: 'SENT' } }),
    ).rejects.toThrow(/email_outbox_sent_consistent/);
    await expect(
      h.prisma.discountCode.create({ data: { code: 'lower-case', kind: 'FIXED', value: 100 } }),
    ).rejects.toThrow(/discount_codes_code_format/);

    // Hardening 3: an order's money adds up, and so does each line's.
    const placed = await order(paid.orderId);
    await expect(
      h.prisma.order.update({
        where: { id: paid.orderId },
        data: { totalMinor: placed.totalMinor - 1 },
      }),
    ).rejects.toThrow(/orders_totals_add_up/);
    await expect(
      h.prisma.order.update({
        where: { id: paid.orderId },
        data: { taxMinor: placed.taxMinor + 100 },
      }),
    ).rejects.toThrow(/orders_totals_add_up/);
    const line = await h.prisma.orderLine.findFirstOrThrow({ where: { orderId: paid.orderId } });
    await expect(
      h.prisma.orderLine.update({ where: { id: line.id }, data: { unitPriceMinor: 1 } }),
    ).rejects.toThrow(/order_lines_total_is_quantity_times_price/);
    // A consistent change is still allowed (the checks are not a freeze).
    await h.prisma.order.update({
      where: { id: paid.orderId },
      data: {
        shippingMinor: placed.shippingMinor + 100,
        totalMinor: placed.totalMinor + 100,
      },
    });
  });
});
