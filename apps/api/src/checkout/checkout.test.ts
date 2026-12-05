import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Response } from 'supertest';
import { JOB_NAMES, type DomainEvent } from '@pgautohub/shared';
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
  guest,
  reservedState,
} from '../../test/checkout-fixtures';
import { DomainEventsService } from '../common/domain-events.service';
import { SessionService } from '../auth/session.service';
import { AvailabilityService } from '../inventory/availability.service';
import { JobDispatcherService } from '../jobs/job-dispatcher.service';
import { CartService } from './cart.service';
import { CheckoutService } from './checkout.service';

/**
 * M5 exit criteria: quantity rules, server-side pricing from the one
 * availability source, reservations that can't oversell, expiry, idempotent
 * order creation, resumable checkout, and shopper ownership.
 */

let h: Harness;
let availability: AvailabilityService;
let carts: CartService;
let checkouts: CheckoutService;
let dispatcher: JobDispatcherService;
let sessions: SessionService;
let events: DomainEventsService;
let rateId: string;
const createdRates: string[] = [];

beforeAll(async () => {
  h = await createHarness();
  await resetTestRedis(h.redis);
  availability = h.app.get(AvailabilityService);
  carts = h.app.get(CartService);
  checkouts = h.app.get(CheckoutService);
  dispatcher = h.app.get(JobDispatcherService);
  sessions = h.app.get(SessionService);
  events = h.app.get(DomainEventsService);
  const rate = await ensureTestRate(h.prisma);
  rateId = rate.id;
  createdRates.push(rate.id);
});

beforeEach(async () => {
  // Order placement is rate-limited per IP; every test starts with a fresh window.
  await resetTestRedis(h.redis);
});

afterAll(async () => {
  await h.prisma.shippingRate.deleteMany({ where: { id: { in: createdRates } } });
  await h.close();
});

const api = () => http(h.app);

/** `pgah_cart=…` from a response's Set-Cookie, if the server set one. */
function cartCookie(res: Response): string | null {
  const cookies = (res.headers['set-cookie'] as unknown as string[] | undefined) ?? [];
  const found = cookies.find((c) => c.startsWith('pgah_cart=') && !c.startsWith('pgah_cart=;'));
  return found ? found.split(';')[0]! : null;
}

/** A guest cart holding these lines, over HTTP. Returns the cart cookie. */
async function guestCart(lines: Array<{ variantId: string; quantity: number }>): Promise<string> {
  let cookie: string | null = null;
  for (const line of lines) {
    const req = api().post('/api/v1/carts/current/lines').send(line);
    if (cookie) req.set('Cookie', cookie);
    const res = await req.expect(200);
    cookie ??= cartCookie(res);
  }
  if (!cookie) throw new Error('No cart cookie');
  return cookie;
}

/** Starts a checkout and fills in everything needed to place the order. */
async function readyCheckout(cookie: string) {
  const started = await api().post('/api/v1/checkouts').set('Cookie', cookie).expect(200);
  const id = started.body.checkout.id as string;
  const res = await api()
    .patch(`/api/v1/checkouts/${id}`)
    .set('Cookie', cookie)
    .send({ email: 'pat@example.test', shippingAddress: ADDRESS, shippingRateId: rateId })
    .expect(200);
  return res.body.checkout as {
    id: string;
    totalMinor: number;
    subtotalMinor: number;
    shippingMinor: number;
    taxMinor: number;
    reservation: { heldUnits: number; expiresAt: string | null };
  };
}

let keyCounter = 0;
const newKey = () => `key-${RUN_TOKEN}-${(keyCounter += 1)}-abcdefgh`;

function placeOrder(
  cookie: string,
  checkoutId: string,
  expectedTotalMinor: number,
  key = newKey(),
) {
  return api()
    .post(`/api/v1/checkouts/${checkoutId}/orders`)
    .set('Cookie', cookie)
    .set('Idempotency-Key', key)
    .send({ expectedTotalMinor });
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

describe('cart: prices and stock come only from the availability snapshot', () => {
  it('prices a line from the snapshot, ignores the variant row until a refresh, then flags the change', async () => {
    const wheel = await createSellable(h.prisma, availability, { stock: [20], priceMinor: 20_000 });
    const cookie = await guestCart([{ variantId: wheel.variantId, quantity: 4 }]);

    // Someone changes the price in the catalog row; the snapshot isn't refreshed yet.
    await h.prisma.variant.update({ where: { id: wheel.variantId }, data: { priceMinor: 9_999 } });
    const stale = await api().get('/api/v1/carts/current').set('Cookie', cookie).expect(200);
    expect(stale.body.cart.lines[0]).toMatchObject({ unitPriceMinor: 20_000, priceChanged: false });
    expect(stale.body.cart.subtotalMinor).toBe(80_000);

    await availability.refresh({ variantIds: [wheel.variantId] });
    const fresh = await api().get('/api/v1/carts/current').set('Cookie', cookie).expect(200);
    expect(fresh.body.cart.lines[0]).toMatchObject({
      unitPriceMinor: 9_999,
      addedAtPriceMinor: 20_000,
      priceChanged: true,
      lineTotalMinor: 39_996,
    });
    expect(fresh.body.cart.subtotalMinor).toBe(39_996);
  });

  it('refuses a variant whose snapshot was never refreshed (fails closed, never $0)', async () => {
    const fresh = await createSellable(h.prisma, availability, { stock: [8], refresh: false });
    const res = await api()
      .post('/api/v1/carts/current/lines')
      .send({ variantId: fresh.variantId, quantity: 1 })
      .expect(409);
    expect(res.body.code).toBe('UNAVAILABLE');
  });

  it('refuses out-of-stock variants and quantities beyond the snapshot stock', async () => {
    const none = await createSellable(h.prisma, availability, { stock: [0] });
    expect(
      (
        await api()
          .post('/api/v1/carts/current/lines')
          .send({ variantId: none.variantId, quantity: 1 })
          .expect(409)
      ).body.code,
    ).toBe('OUT_OF_STOCK');
    const few = await createSellable(h.prisma, availability, { stock: [3] });
    expect(
      (
        await api()
          .post('/api/v1/carts/current/lines')
          .send({ variantId: few.variantId, quantity: 5 })
          .expect(409)
      ).body.code,
    ).toBe('INSUFFICIENT_STOCK');
  });
});

describe('cart: quantity rules (wheels: min 4, step 4)', () => {
  it('accepts 4 and 8, refuses 3, 6 and 10 with 422', async () => {
    const wheel = await createSellable(h.prisma, availability, {
      stock: [40],
      minQuantity: 4,
      quantityStep: 4,
    });
    for (const quantity of [1, 3, 6]) {
      const res = await api()
        .post('/api/v1/carts/current/lines')
        .send({ variantId: wheel.variantId, quantity })
        .expect(422);
      expect(res.body.code).toBe('QUANTITY_RULE');
    }
    const cookie = await guestCart([{ variantId: wheel.variantId, quantity: 4 }]);
    // Adding 4 more makes 8: valid. Adding 2 would make 10: refused.
    await api()
      .post('/api/v1/carts/current/lines')
      .set('Cookie', cookie)
      .send({ variantId: wheel.variantId, quantity: 4 })
      .expect(200);
    await api()
      .post('/api/v1/carts/current/lines')
      .set('Cookie', cookie)
      .send({ variantId: wheel.variantId, quantity: 2 })
      .expect(422);
    await api()
      .put(`/api/v1/carts/current/lines/${wheel.variantId}`)
      .set('Cookie', cookie)
      .send({ quantity: 10 })
      .expect(422);
    const cart = await api().get('/api/v1/carts/current').set('Cookie', cookie).expect(200);
    expect(cart.body.cart.lines[0]).toMatchObject({ quantity: 8, minQuantity: 4, quantityStep: 4 });
  });

  it('a wheel with fewer than one set left is out of stock for page, feed and cart alike', async () => {
    const wheel = await createSellable(h.prisma, availability, {
      stock: [2, 1],
      minQuantity: 4,
      quantityStep: 4,
    });
    const snapshot = (await availability.forVariants([wheel.variantId])).get(wheel.variantId)!;
    expect(snapshot).toMatchObject({
      status: 'OUT_OF_STOCK',
      availableQuantity: 3,
      minQuantity: 4,
    });
  });
});

describe('catalog → snapshot: the quantity rule travels with availability', () => {
  it('an admin sets the rule on the product; refresh carries it; an unrelated edit keeps it', async () => {
    const owner = await createAdmin(h.prisma, 'OWNER');
    const cookie = await loginAdmin(h.app, owner.email);
    const item = await createSellable(h.prisma, availability, { stock: [20] });
    await api()
      .patch(`/api/v1/products/${item.productId}`)
      .set('Cookie', cookie)
      .send({ minOrderQuantity: 4, orderQuantityStep: 4 })
      .expect(200);
    await api()
      .patch(`/api/v1/products/${item.productId}`)
      .set('Cookie', cookie)
      .send({ minOrderQuantity: 0 })
      .expect(400);
    await availability.refresh({ productIds: [item.productId] });
    const snapshot = (await availability.forVariants([item.variantId])).get(item.variantId)!;
    expect(snapshot).toMatchObject({ minQuantity: 4, quantityStep: 4 });

    await api()
      .patch(`/api/v1/products/${item.productId}`)
      .set('Cookie', cookie)
      .send({ metaTitle: 'Renamed' })
      .expect(200);
    const product = await h.prisma.product.findUniqueOrThrow({ where: { id: item.productId } });
    expect(product).toMatchObject({ minOrderQuantity: 4, orderQuantityStep: 4 });
  });
});

describe('cart: tampered input is refused at the boundary', () => {
  it('rejects client prices, totals and ids, and malformed quantities', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [10] });
    const bad = [
      { variantId: item.variantId, quantity: 1, unitPriceMinor: 1 },
      { variantId: item.variantId, quantity: 1, priceMinor: 0 },
      { variantId: item.variantId, quantity: 1, cartId: 'someone-elses' },
      { variantId: item.variantId, quantity: 0 },
      { variantId: item.variantId, quantity: -4 },
      { variantId: item.variantId, quantity: 4.5 },
      { variantId: item.variantId, quantity: '4' },
      { variantId: item.variantId, quantity: 101 },
      { variantId: item.variantId },
    ];
    for (const body of bad) {
      await api().post('/api/v1/carts/current/lines').send(body).expect(400);
    }
    expect(await h.prisma.cartLine.count({ where: { variantId: item.variantId } })).toBe(0);
  });

  it('rejects a price or total smuggled into a checkout update or order', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [10] });
    const cookie = await guestCart([{ variantId: item.variantId, quantity: 1 }]);
    const checkout = await readyCheckout(cookie);
    await api()
      .patch(`/api/v1/checkouts/${checkout.id}`)
      .set('Cookie', cookie)
      .send({ totalMinor: 1 })
      .expect(400);
    await api()
      .post(`/api/v1/checkouts/${checkout.id}/orders`)
      .set('Cookie', cookie)
      .set('Idempotency-Key', newKey())
      .send({ expectedTotalMinor: checkout.totalMinor, shippingMinor: 0 })
      .expect(400);
  });
});

describe('cart ownership', () => {
  it('a guest token opens only a guest cart; a customer cart is reachable only by its customer', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [50] });
    const a = await createCustomer(h.prisma, sessions);
    const b = await createCustomer(h.prisma, sessions);

    // A guest builds a cart, then signs in as A: the guest cart becomes A's.
    const token = await guestCart([{ variantId: item.variantId, quantity: 2 }]);
    const claimed = await api()
      .get('/api/v1/carts/current')
      .set('Cookie', [token, a.cookie!])
      .expect(200);
    expect(claimed.body.cart.lines).toHaveLength(1);
    const aCartId = claimed.body.cart.id as string;
    expect((await h.prisma.cart.findUniqueOrThrow({ where: { id: aCartId } })).customerId).toBe(
      a.actor.id,
    );

    // The old token now opens nothing — for a guest, and for customer B.
    expect(
      (await api().get('/api/v1/carts/current').set('Cookie', token).expect(200)).body.cart,
    ).toBeNull();
    const bView = await api()
      .get('/api/v1/carts/current')
      .set('Cookie', [token, b.cookie!])
      .expect(200);
    expect(bView.body.cart).toBeNull();

    // B adding with A's old token gets B's own cart; A's is untouched.
    const bAdd = await api()
      .post('/api/v1/carts/current/lines')
      .set('Cookie', [token, b.cookie!])
      .send({ variantId: item.variantId, quantity: 5 })
      .expect(200);
    expect(bAdd.body.cart.id).not.toBe(aCartId);
    const aLines = await h.prisma.cartLine.findMany({ where: { cartId: aCartId } });
    expect(aLines.map((l) => l.quantity)).toEqual([2]);

    // B can't read, change or order from A's checkout: 404, not 403.
    const aCheckout = await api().post('/api/v1/checkouts').set('Cookie', a.cookie!).expect(200);
    const id = aCheckout.body.checkout.id as string;
    await api().get(`/api/v1/checkouts/${id}`).set('Cookie', b.cookie!).expect(404);
    await api().get(`/api/v1/checkouts/${id}`).set('Cookie', token).expect(404);
    await api().get(`/api/v1/checkouts/${id}`).expect(404);
    await api()
      .patch(`/api/v1/checkouts/${id}`)
      .set('Cookie', b.cookie!)
      .send({ email: 'thief@example.test' })
      .expect(404);
    await placeOrder(b.cookie!, id, 0).expect(404);
    expect((await h.prisma.checkout.findUniqueOrThrow({ where: { id } })).email).toBe(
      a.actor.email,
    );
  });

  it("a guest can't reach another guest's checkout", async () => {
    const item = await createSellable(h.prisma, availability, { stock: [10] });
    const mine = await guestCart([{ variantId: item.variantId, quantity: 1 }]);
    const theirs = await guestCart([{ variantId: item.variantId, quantity: 1 }]);
    const checkout = await readyCheckout(mine);
    await api().get(`/api/v1/checkouts/${checkout.id}`).set('Cookie', theirs).expect(404);
    await placeOrder(theirs, checkout.id, checkout.totalMinor).expect(404);
  });

  it("merges a guest cart into the customer's existing cart on their next request", async () => {
    const x = await createSellable(h.prisma, availability, { stock: [50] });
    const y = await createSellable(h.prisma, availability, { stock: [50] });
    const c = await createCustomer(h.prisma, sessions);
    await api()
      .post('/api/v1/carts/current/lines')
      .set('Cookie', c.cookie!)
      .send({ variantId: x.variantId, quantity: 1 })
      .expect(200);
    const token = await guestCart([
      { variantId: x.variantId, quantity: 2 },
      { variantId: y.variantId, quantity: 3 },
    ]);
    const merged: DomainEvent[] = [];
    const off = events.on('cart.merged', (e) => merged.push(e));
    const res = await api()
      .get('/api/v1/carts/current')
      .set('Cookie', [token, c.cookie!])
      .expect(200);
    off();
    const quantities = Object.fromEntries(
      (res.body.cart.lines as Array<{ variantId: string; quantity: number }>).map((l) => [
        l.variantId,
        l.quantity,
      ]),
    );
    expect(quantities).toEqual({ [x.variantId]: 3, [y.variantId]: 3 });
    expect(merged).toHaveLength(1);
    // The response clears the now-useless guest cookie.
    const setCookies = res.headers['set-cookie'] as unknown as string[];
    expect(setCookies.some((s) => s.startsWith('pgah_cart=;'))).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe('reservations', () => {
  it('starting checkout holds the stock; reserved always equals the active reservations', async () => {
    const wheel = await createSellable(h.prisma, availability, {
      stock: [12],
      minQuantity: 4,
      quantityStep: 4,
    });
    const cookie = await guestCart([{ variantId: wheel.variantId, quantity: 8 }]);
    const seen: DomainEvent[] = [];
    const off = events.on('inventory.reserved', (e) => seen.push(e));
    const res = await api().post('/api/v1/checkouts').set('Cookie', cookie).expect(200);
    off();
    expect(res.body.checkout.reservation.heldUnits).toBe(8);
    expect(seen).toHaveLength(1);
    expect(await reservedState(h.prisma, wheel.locations[0]!.levelId)).toEqual({
      onHand: 12,
      reserved: 8,
      activeSum: 8,
    });

    // Reservation reaches the one availability snapshot — via the refresh job.
    await dispatcher.dispatch(JOB_NAMES.refreshAvailability, { variantIds: [wheel.variantId] });
    const snapshot = (await availability.forVariants([wheel.variantId])).get(wheel.variantId)!;
    expect(snapshot.availableQuantity).toBe(4);

    // Starting again (resume) doesn't double-reserve.
    await api().post('/api/v1/checkouts').set('Cookie', cookie).expect(200);
    expect((await reservedState(h.prisma, wheel.locations[0]!.levelId)).reserved).toBe(8);
  });

  it('ships a line from one warehouse when one can, and splits only when none can', async () => {
    const one = await createSellable(h.prisma, availability, { stock: [3, 5] });
    const cookie = await guestCart([{ variantId: one.variantId, quantity: 4 }]);
    await api().post('/api/v1/checkouts').set('Cookie', cookie).expect(200);
    expect((await reservedState(h.prisma, one.locations[0]!.levelId)).reserved).toBe(0);
    expect((await reservedState(h.prisma, one.locations[1]!.levelId)).reserved).toBe(4);

    const split = await createSellable(h.prisma, availability, { stock: [3, 3] });
    const cookie2 = await guestCart([{ variantId: split.variantId, quantity: 5 }]);
    await api().post('/api/v1/checkouts').set('Cookie', cookie2).expect(200);
    const held = [
      (await reservedState(h.prisma, split.locations[0]!.levelId)).reserved,
      (await reservedState(h.prisma, split.locations[1]!.levelId)).reserved,
    ].sort();
    expect(held).toEqual([2, 3]);
  });

  it('no oversell under concurrency: of six shoppers racing for the last set, exactly one gets it', async () => {
    const wheel = await createSellable(h.prisma, availability, {
      stock: [4],
      minQuantity: 4,
      quantityStep: 4,
    });
    const shoppers = await Promise.all(
      Array.from({ length: 6 }, () => guestCart([{ variantId: wheel.variantId, quantity: 4 }])),
    );
    const results = await Promise.all(
      shoppers.map((cookie) => api().post('/api/v1/checkouts').set('Cookie', cookie)),
    );
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([200, 409, 409, 409, 409, 409]);
    for (const r of results.filter((r) => r.status === 409))
      expect(r.body.code).toBe('OUT_OF_STOCK');
    expect(await reservedState(h.prisma, wheel.locations[0]!.levelId)).toEqual({
      onHand: 4,
      reserved: 4,
      activeSum: 4,
    });

    // The snapshot now says OUT_OF_STOCK for everyone — page, feed and the
    // losers' carts — but the winner's own held set still counts as theirs.
    await availability.refresh({ variantIds: [wheel.variantId] });
    expect((await availability.forVariants([wheel.variantId])).get(wheel.variantId)!.status).toBe(
      'OUT_OF_STOCK',
    );
    const winner = shoppers[results.findIndex((r) => r.status === 200)]!;
    const loser = shoppers[results.findIndex((r) => r.status === 409)]!;
    const loserCart = await api().get('/api/v1/carts/current').set('Cookie', loser).expect(200);
    expect(loserCart.body.cart.lines[0].problem.code).toBe('OUT_OF_STOCK');
    const checkout = await readyCheckout(winner);
    expect(checkout.totalMinor).toBeGreaterThan(0);
    await placeOrder(winner, checkout.id, checkout.totalMinor).expect(201);
  });

  it('no oversell when racing straight to the order: two shoppers, one set, one order', async () => {
    const wheel = await createSellable(h.prisma, availability, {
      stock: [4],
      minQuantity: 4,
      quantityStep: 4,
    });
    const a = await guestCart([{ variantId: wheel.variantId, quantity: 4 }]);
    const b = await guestCart([{ variantId: wheel.variantId, quantity: 4 }]);
    const ca = await readyCheckout(a);
    // A's hold lapses and is swept; B now holds the set.
    await h.prisma.inventoryReservation.updateMany({
      where: { checkoutId: ca.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await checkouts.expireReservations();
    const cb = await readyCheckout(b);
    // Both submit at once: A must re-reserve and finds nothing left.
    const [ra, rb] = await Promise.all([
      placeOrder(a, ca.id, ca.totalMinor),
      placeOrder(b, cb.id, cb.totalMinor),
    ]);
    expect([ra.status, rb.status]).toEqual([409, 201]);
    expect(ra.body.code).toBe('OUT_OF_STOCK');
    expect(await reservedState(h.prisma, wheel.locations[0]!.levelId)).toEqual({
      onHand: 4,
      reserved: 4,
      activeSum: 4,
    });
  });

  it('changing the cart gives the held stock back', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [10] });
    const cookie = await guestCart([{ variantId: item.variantId, quantity: 3 }]);
    await api().post('/api/v1/checkouts').set('Cookie', cookie).expect(200);
    expect((await reservedState(h.prisma, item.locations[0]!.levelId)).reserved).toBe(3);
    await api()
      .put(`/api/v1/carts/current/lines/${item.variantId}`)
      .set('Cookie', cookie)
      .send({ quantity: 5 })
      .expect(200);
    expect(await reservedState(h.prisma, item.locations[0]!.levelId)).toEqual({
      onHand: 10,
      reserved: 0,
      activeSum: 0,
    });
  });

  it('expired holds are released by the sweep job, and the checkout resumes by holding again', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [6] });
    const cookie = await guestCart([{ variantId: item.variantId, quantity: 4 }]);
    const checkout = await readyCheckout(cookie);
    await h.prisma.inventoryReservation.updateMany({
      where: { checkoutId: checkout.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    const released: DomainEvent[] = [];
    const off = events.on('inventory.released', (e) => released.push(e));
    await dispatcher.dispatch(JOB_NAMES.releaseExpiredReservations, {});
    off();
    expect(released.some((e) => (e.payload as { reason: string }).reason === 'expired')).toBe(true);
    expect(await reservedState(h.prisma, item.locations[0]!.levelId)).toEqual({
      onHand: 6,
      reserved: 0,
      activeSum: 0,
    });
    const row = await h.prisma.inventoryReservation.findFirstOrThrow({
      where: { checkoutId: checkout.id },
    });
    expect(row).toMatchObject({ status: 'RELEASED', releaseReason: 'expired' });

    // Resumable: the saved address and rate are still there, and placing the
    // order takes the stock again.
    const view = await api()
      .get(`/api/v1/checkouts/${checkout.id}`)
      .set('Cookie', cookie)
      .expect(200);
    expect(view.body.checkout).toMatchObject({
      email: 'pat@example.test',
      shippingRateId: rateId,
      reservation: { heldUnits: 0 },
    });
    const placed = await placeOrder(cookie, checkout.id, view.body.checkout.totalMinor).expect(201);
    expect(placed.body.order.status).toBe('PENDING');
    expect((await reservedState(h.prisma, item.locations[0]!.levelId)).reserved).toBe(4);
  });

  it('a lapsed but unswept hold is simply extended', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [6] });
    const cookie = await guestCart([{ variantId: item.variantId, quantity: 2 }]);
    const checkout = await readyCheckout(cookie);
    await h.prisma.inventoryReservation.updateMany({
      where: { checkoutId: checkout.id },
      data: { expiresAt: new Date(Date.now() - 1000) },
    });
    await api()
      .patch(`/api/v1/checkouts/${checkout.id}`)
      .set('Cookie', cookie)
      .send({ email: 'new@example.test' })
      .expect(200);
    const rows = await h.prisma.inventoryReservation.findMany({
      where: { checkoutId: checkout.id },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('ACTIVE');
    expect(rows[0]!.expiresAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('cancels unpaid orders after the payment window and gives their stock back', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [5] });
    const cookie = await guestCart([{ variantId: item.variantId, quantity: 5 }]);
    const checkout = await readyCheckout(cookie);
    const placed = await placeOrder(cookie, checkout.id, checkout.totalMinor).expect(201);
    const orderId = placed.body.order.id as string;
    expect((await reservedState(h.prisma, item.locations[0]!.levelId)).reserved).toBe(5);

    // Not yet due: nothing happens.
    await checkouts.expireReservations();
    expect((await h.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe(
      'PENDING',
    );

    await h.prisma.order.update({
      where: { id: orderId },
      data: { placedAt: new Date(Date.now() - 61 * 60_000) },
    });
    const cancelled: DomainEvent[] = [];
    const off = events.on('order.cancelled', (e) => cancelled.push(e));
    await checkouts.expireReservations();
    off();
    expect((await h.prisma.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe(
      'CANCELLED',
    );
    expect(cancelled.map((e) => (e.payload as { orderId: string }).orderId)).toContain(orderId);
    expect(await reservedState(h.prisma, item.locations[0]!.levelId)).toEqual({
      onHand: 5,
      reserved: 0,
      activeSum: 0,
    });
  });

  it('untracked variants sell without a reservation', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [], tracked: false });
    const cookie = await guestCart([{ variantId: item.variantId, quantity: 3 }]);
    const checkout = await readyCheckout(cookie);
    expect(checkout.reservation.heldUnits).toBe(0);
    await placeOrder(cookie, checkout.id, checkout.totalMinor).expect(201);
  });
});

// ---------------------------------------------------------------------------

describe('placing an order', () => {
  it('refuses an incomplete checkout with the missing fields', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [5] });
    const cookie = await guestCart([{ variantId: item.variantId, quantity: 1 }]);
    const started = await api().post('/api/v1/checkouts').set('Cookie', cookie).expect(200);
    const res = await placeOrder(cookie, started.body.checkout.id, 0).expect(422);
    expect(res.body).toMatchObject({
      code: 'CHECKOUT_INCOMPLETE',
      missing: ['email', 'shippingAddress', 'shippingRateId'],
    });
  });

  it('computes the total server-side and refuses a tampered expected total', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [20], priceMinor: 12_345 });
    const cookie = await guestCart([{ variantId: item.variantId, quantity: 2 }]);
    const checkout = await readyCheckout(cookie);
    expect(checkout).toMatchObject({
      subtotalMinor: 24_690,
      shippingMinor: 1_500,
      taxMinor: 0,
      totalMinor: 26_190,
    });

    const tampered = await placeOrder(cookie, checkout.id, 100).expect(409);
    expect(tampered.body).toMatchObject({ code: 'TOTAL_CHANGED', totalMinor: 26_190 });
    expect(await h.prisma.order.count({ where: { checkout: { id: checkout.id } } })).toBe(0);

    const placed = await placeOrder(cookie, checkout.id, 26_190).expect(201);
    expect(placed.body.order).toMatchObject({
      status: 'PENDING',
      subtotalMinor: 24_690,
      shippingMinor: 1_500,
      taxMinor: 0,
      totalMinor: 26_190,
      email: 'pat@example.test',
      lines: [{ sku: item.sku, quantity: 2, unitPriceMinor: 12_345, totalMinor: 24_690 }],
    });
    const order = await h.prisma.order.findUniqueOrThrow({ where: { id: placed.body.order.id } });
    expect(order).toMatchObject({ taxProvider: 'none', shippingMethod: expect.any(String) });
    // The cart is converted and the next request starts a fresh one.
    const after = await api().get('/api/v1/carts/current').set('Cookie', cookie).expect(200);
    expect(after.body.cart).toBeNull();
    // Reservations now belong to the order.
    const holds = await h.prisma.inventoryReservation.findMany({
      where: { checkoutId: checkout.id },
    });
    expect(holds.every((r) => r.orderId === order.id && r.status === 'ACTIVE')).toBe(true);
  });

  it('refuses when the price moved after the shopper saw the total', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [20], priceMinor: 10_000 });
    const cookie = await guestCart([{ variantId: item.variantId, quantity: 1 }]);
    const checkout = await readyCheckout(cookie);
    await h.prisma.variant.update({ where: { id: item.variantId }, data: { priceMinor: 15_000 } });
    await availability.refresh({ variantIds: [item.variantId] });
    const res = await placeOrder(cookie, checkout.id, checkout.totalMinor).expect(409);
    expect(res.body).toMatchObject({ code: 'TOTAL_CHANGED', totalMinor: 16_500 });
  });

  it('is idempotent: a replayed key returns the same order, never a second one', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [20] });
    const cookie = await guestCart([{ variantId: item.variantId, quantity: 2 }]);
    const checkout = await readyCheckout(cookie);
    const key = newKey();

    const first = await placeOrder(cookie, checkout.id, checkout.totalMinor, key).expect(201);
    const again = await placeOrder(cookie, checkout.id, checkout.totalMinor, key).expect(200);
    expect(again.body).toMatchObject({ replayed: true, order: { id: first.body.order.id } });
    expect(again.body.order.orderNumber).toBe(first.body.order.orderNumber);

    // A different key for the same checkout doesn't make a second order either.
    const other = await placeOrder(cookie, checkout.id, checkout.totalMinor).expect(409);
    expect(other.body).toMatchObject({ code: 'CHECKOUT_COMPLETED', orderId: first.body.order.id });
    expect(await h.prisma.order.count({ where: { checkout: { id: checkout.id } } })).toBe(1);
    expect((await reservedState(h.prisma, item.locations[0]!.levelId)).reserved).toBe(2);
  });

  it('concurrent submits with one key produce one order, and all get it', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [20] });
    const cookie = await guestCart([{ variantId: item.variantId, quantity: 1 }]);
    const checkout = await readyCheckout(cookie);
    const key = newKey();
    const results = await Promise.all(
      Array.from({ length: 4 }, () => placeOrder(cookie, checkout.id, checkout.totalMinor, key)),
    );
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 201]);
    expect(new Set(results.map((r) => r.body.order.id)).size).toBe(1);
    const orders = await h.prisma.order.findMany({
      where: { idempotencyKey: `${checkout.id}:${key}` },
    });
    expect(orders).toHaveLength(1);
  });

  it('requires a well-formed Idempotency-Key', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [5] });
    const cookie = await guestCart([{ variantId: item.variantId, quantity: 1 }]);
    const checkout = await readyCheckout(cookie);
    await api()
      .post(`/api/v1/checkouts/${checkout.id}/orders`)
      .set('Cookie', cookie)
      .send({ expectedTotalMinor: checkout.totalMinor })
      .expect(400);
    await placeOrder(cookie, checkout.id, checkout.totalMinor, 'short').expect(400);
  });

  it('refuses an unknown shipping rate and a cart that is empty', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [5] });
    const cookie = await guestCart([{ variantId: item.variantId, quantity: 1 }]);
    const started = await api().post('/api/v1/checkouts').set('Cookie', cookie).expect(200);
    await api()
      .patch(`/api/v1/checkouts/${started.body.checkout.id}`)
      .set('Cookie', cookie)
      .send({ shippingRateId: 'no-such-rate' })
      .expect(422);
    await api().post('/api/v1/checkouts').expect(422);
  });

  it('a signed-in customer’s order is linked to them; the service checks ownership too', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [5] });
    const c = await createCustomer(h.prisma, sessions);
    await carts.addLine(c.shopper, { variantId: item.variantId, quantity: 1 });
    const { checkout } = await checkouts.start(c.shopper);
    expect(checkout.email).toBe(c.actor.email);
    await checkouts.update(c.shopper, checkout.id, {
      shippingAddress: ADDRESS,
      shippingRateId: rateId,
    });
    await expect(checkouts.get(guest('x'.repeat(43)), checkout.id)).rejects.toThrow(/not found/i);
    const view = await checkouts.get(c.shopper, checkout.id);
    const { order } = await checkouts.placeOrder(c.shopper, checkout.id, newKey(), {
      expectedTotalMinor: view.totalMinor!,
    });
    expect((await h.prisma.order.findUniqueOrThrow({ where: { id: order.id } })).customerId).toBe(
      c.actor.id,
    );
  });
});

// ---------------------------------------------------------------------------

describe('query counts (no N+1)', () => {
  it('cart view: the same number of queries for 2 lines as for 6', async () => {
    const items = await Promise.all(
      Array.from({ length: 6 }, () => createSellable(h.prisma, availability, { stock: [10] })),
    );
    const two = await guestCart(
      items.slice(0, 2).map((i) => ({ variantId: i.variantId, quantity: 1 })),
    );
    const six = await guestCart(items.map((i) => ({ variantId: i.variantId, quantity: 1 })));
    const count = async (cookie: string) =>
      (
        await countQueries(() =>
          api().get('/api/v1/carts/current').set('Cookie', cookie).expect(200),
        )
      ).n;
    const n2 = await count(two);
    const n6 = await count(six);
    expect(n6).toBe(n2);
    expect(n2).toBeLessThanOrEqual(12);
  });

  it('checkout view: the same number of queries for 2 lines as for 6', async () => {
    const items = await Promise.all(
      Array.from({ length: 6 }, () => createSellable(h.prisma, availability, { stock: [10] })),
    );
    const two = await guestCart(
      items.slice(0, 2).map((i) => ({ variantId: i.variantId, quantity: 1 })),
    );
    const six = await guestCart(items.map((i) => ({ variantId: i.variantId, quantity: 1 })));
    const c2 = await readyCheckout(two);
    const c6 = await readyCheckout(six);
    const count = async (cookie: string, id: string) =>
      (
        await countQueries(() =>
          api().get(`/api/v1/checkouts/${id}`).set('Cookie', cookie).expect(200),
        )
      ).n;
    const n2 = await count(two, c2.id);
    const n6 = await count(six, c6.id);
    expect(n6).toBe(n2);
    expect(n2).toBeLessThanOrEqual(16);
  });

  it('admin cart list: constant queries regardless of carts and lines', async () => {
    const admin = await createAdmin(h.prisma, 'STAFF');
    const cookie = await loginAdmin(h.app, admin.email);
    const item = await createSellable(h.prisma, availability, { stock: [100] });
    const count = async () =>
      countQueries(() => api().get('/api/v1/carts?perPage=100').set('Cookie', cookie).expect(200));
    await guestCart([{ variantId: item.variantId, quantity: 1 }]);
    const before = await count();
    for (let i = 0; i < 4; i++) await guestCart([{ variantId: item.variantId, quantity: 2 }]);
    const after = await count();
    expect(after.n).toBe(before.n);
    expect(after.result.body.items[0]).toMatchObject({
      status: expect.any(String),
      itemCount: expect.any(Number),
    });
  });
});

describe('admin: shipping rates and carts', () => {
  it('only roles with settings:write manage rates, and every change is audited', async () => {
    const owner = await createAdmin(h.prisma, 'OWNER');
    const staff = await createAdmin(h.prisma, 'STAFF');
    const ownerCookie = await loginAdmin(h.app, owner.email);
    const staffCookie = await loginAdmin(h.app, staff.email);
    const body = {
      name: `Freight ${RUN_TOKEN}`,
      kind: 'WEIGHT',
      amountMinor: 9_900,
      minWeightGrams: 20_000,
    };

    await api().post('/api/v1/shipping-rates').set('Cookie', staffCookie).send(body).expect(403);
    await api().get('/api/v1/shipping-rates').set('Cookie', staffCookie).expect(403);
    const created = await api()
      .post('/api/v1/shipping-rates')
      .set('Cookie', ownerCookie)
      .send(body)
      .expect(201);
    createdRates.push(created.body.id);
    expect(created.body).toMatchObject({
      kind: 'WEIGHT',
      minWeightGrams: 20_000,
      maxWeightGrams: null,
    });

    await api()
      .post('/api/v1/shipping-rates')
      .set('Cookie', ownerCookie)
      .send({ ...body, kind: 'FLAT' })
      .expect(400); // weight bounds on a flat rate are unknown keys
    await api()
      .put(`/api/v1/shipping-rates/${created.body.id}`)
      .set('Cookie', ownerCookie)
      .send({ ...body, amountMinor: 12_900 })
      .expect(200);
    await api()
      .delete(`/api/v1/shipping-rates/${created.body.id}`)
      .set('Cookie', staffCookie)
      .expect(403);
    await api()
      .delete(`/api/v1/shipping-rates/${created.body.id}`)
      .set('Cookie', ownerCookie)
      .expect(204);

    const audit = await h.prisma.auditLog.findMany({
      where: { subjectType: 'shipping_rate', subjectId: created.body.id },
      orderBy: { createdAt: 'asc' },
    });
    expect(audit.map((a) => a.action)).toEqual([
      'shipping_rate.created',
      'shipping_rate.updated',
      'shipping_rate.deleted',
    ]);
  });

  it('FULFILLMENT can’t list carts; customers can’t reach admin routes', async () => {
    const fulfillment = await createAdmin(h.prisma, 'FULFILLMENT');
    const cookie = await loginAdmin(h.app, fulfillment.email);
    await api().get('/api/v1/carts').set('Cookie', cookie).expect(403);
    const c = await createCustomer(h.prisma, sessions);
    await api().get('/api/v1/carts').set('Cookie', c.cookie!).expect(401);
    await api().get('/api/v1/shipping-rates').set('Cookie', c.cookie!).expect(401);
  });

  it('weight-based rates need a known weight; the free threshold zeroes a rate', async () => {
    const heavy = await createSellable(h.prisma, availability, {
      stock: [8],
      weightGrams: 12_000,
      priceMinor: 30_000,
    });
    const unknown = await createSellable(h.prisma, availability, { stock: [8], weightGrams: null });
    const freight = await h.prisma.shippingRate.create({
      data: {
        name: `Freight ${RUN_TOKEN}-w`,
        kind: 'WEIGHT',
        amountMinor: 8_000,
        minWeightGrams: 40_000,
      },
    });
    const free = await h.prisma.shippingRate.create({
      data: {
        name: `Free ${RUN_TOKEN}-f`,
        kind: 'FLAT',
        amountMinor: 2_000,
        freeOverMinor: 100_000,
      },
    });
    createdRates.push(freight.id, free.id);

    const set = await guestCart([{ variantId: heavy.variantId, quantity: 4 }]);
    const view = (await api().post('/api/v1/checkouts').set('Cookie', set).expect(200)).body
      .checkout;
    const options = new Map(
      (view.shippingOptions as Array<{ rateId: string; amountMinor: number }>).map((o) => [
        o.rateId,
        o.amountMinor,
      ]),
    );
    expect(options.get(freight.id)).toBe(8_000); // 48 kg
    expect(options.get(free.id)).toBe(0); // $1,200 subtotal

    const mixed = await guestCart([
      { variantId: heavy.variantId, quantity: 4 },
      { variantId: unknown.variantId, quantity: 1 },
    ]);
    const mixedView = (await api().post('/api/v1/checkouts').set('Cookie', mixed).expect(200)).body
      .checkout;
    const ids = (mixedView.shippingOptions as Array<{ rateId: string }>).map((o) => o.rateId);
    expect(ids).not.toContain(freight.id);
    expect(ids).toContain(free.id);
  });
});

describe('public route rate limits', () => {
  /** Fills a scope's window for this client so the next request is over the limit. */
  async function exhaust(scope: string, limit: number) {
    const keys = await h.redis.client.keys(`ratelimit:${scope}:*`);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) await h.redis.client.set(key, String(limit), 'EX', 600);
  }

  it('cart writes past the window get 429 with Retry-After data; reads keep a separate budget', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [8] });
    const added = await api()
      .post('/api/v1/carts/current/lines')
      .send({ variantId: item.variantId, quantity: 4 })
      .expect(200);
    const cookie = cartCookie(added)!;
    await exhaust('cart-write', 300);

    const refused = await api()
      .put(`/api/v1/carts/current/lines/${item.variantId}`)
      .set('Cookie', cookie)
      .send({ quantity: 8 })
      .expect(429);
    expect(refused.body.retryAfter).toBeGreaterThan(0);
    const cart = await api().get('/api/v1/carts/current').set('Cookie', cookie).expect(200);
    expect(cart.body.cart.lines[0].quantity).toBe(4);
  });

  it('checkout start and update share one write budget (each may cost a tax call)', async () => {
    const item = await createSellable(h.prisma, availability, { stock: [4] });
    const added = await api()
      .post('/api/v1/carts/current/lines')
      .send({ variantId: item.variantId, quantity: 4 })
      .expect(200);
    const cookie = cartCookie(added)!;
    const started = await api().post('/api/v1/checkouts').set('Cookie', cookie).expect(200);
    await exhaust('checkout-write', 120);
    await api()
      .patch(`/api/v1/checkouts/${started.body.checkout.id}`)
      .set('Cookie', cookie)
      .send({ email: 'limit@example.test' })
      .expect(429);
    await api().post('/api/v1/checkouts').set('Cookie', cookie).expect(429);
  });
});
