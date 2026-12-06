import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@pgautohub/db';
import {
  CHECKOUT_RESERVATION_MINUTES,
  MIN_CHARGE_MINOR,
  ORDER_PAYMENT_WINDOW_MINUTES,
  type DiscountProblem,
  type Money,
  type PlaceOrderInput,
  type ShippingOption,
  type UpdateCheckoutInput,
  type UsAddress,
  allocate,
  discountAmount,
  discountProblem,
  money,
  orderTotals,
  shippingOptions,
  subtract,
  usAddressSchema,
} from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AvailabilityService } from '../inventory/availability.service';
import {
  InsufficientStockError,
  type ReleaseResult,
  type ReserveResult,
  attachToOrder,
  releaseExpired,
  releaseForOrders,
  reserveForCheckout,
} from '../inventory/inventory-reservations';
import {
  type PricedCart,
  cartLineInclude,
  heldByVariant,
  priceCart,
  pricedLineView,
} from './cart-pricing';
import { CartService } from './cart.service';
import { ShippingRatesService } from './shipping-rates.service';
import { type DiscountCodeRow, DiscountsService, toRule } from '../discounts/discounts.service';
import {
  TAX_CALCULATOR,
  TaxAddressError,
  type TaxCalculator,
  type TaxRequest,
  type TaxResult,
} from './tax';
import type { Shopper } from './shopper';
import { orderStatusPath } from '../email/email-config';

type Tx = Prisma.TransactionClient;

/** Rows released per sweep transaction, so one sweep never holds many locks. */
const SWEEP_BATCH = 500;

const checkoutSelect = {
  id: true,
  status: true,
  email: true,
  shippingAddress: true,
  billingAddress: true,
  shippingRateId: true,
  discountCodeId: true,
  orderId: true,
  cart: { select: { id: true, token: true, customerId: true, currency: true } },
} satisfies Prisma.CheckoutSelect;
type CheckoutRow = Prisma.CheckoutGetPayload<{ select: typeof checkoutSelect }>;

/** Everything a checkout total is made of, computed from server-side data only. */
interface Quote {
  priced: PricedCart;
  options: ShippingOption[];
  shipping: ShippingOption | null;
  shipTo: UsAddress | null;
  tax: TaxResult | null;
  /**
   * Why tax (and so the total) is missing although everything else is ready:
   * the provider rejected the address, or could not be reached. The view shows
   * it; placing an order is refused until it clears.
   */
  taxError: 'TAX_ADDRESS_INVALID' | 'TAX_UNAVAILABLE' | null;
  /** M7: the applied code and what it takes off the merchandise, when it is valid now. */
  discount: { codeId: string; code: string; amount: Money } | null;
  /** M7: why the applied code doesn't apply right now (expired, used up, below its minimum…). */
  discountError: DiscountProblem | null;
  total: Money | null;
  /** Identifies the inputs of this quote; re-checked under lock before an order is written. */
  fingerprint: string;
}

const conflict = (code: string, message: string, extra: object = {}) =>
  new ConflictException({ statusCode: 409, code, message, ...extra });

/**
 * Checkout (M5): the resumable path from a cart to a PENDING order.
 *
 *   POST /checkouts          start (or resume) for the shopper's cart; holds stock
 *   PATCH /checkouts/:id     email, addresses, shipping rate; re-holds stock
 *   POST /checkouts/:id/orders   Idempotency-Key → one order, however often sent
 *
 * The client never supplies a price, total, tax or quantity here: lines come
 * from the cart, prices from AvailabilityService, shipping from the rate
 * rules, tax from the TaxCalculator. The client's `expectedTotalMinor` is
 * only compared with the server's total.
 *
 * Stock is held by reservations (inventory-reservations.ts) for
 * CHECKOUT_RESERVATION_MINUTES, extended by every checkout write, and handed
 * to the order for ORDER_PAYMENT_WINDOW_MINUTES when it is placed. The sweep
 * job releases what expires and cancels orders that were never paid.
 */
@Injectable()
export class CheckoutService {
  private readonly logger = new Logger(CheckoutService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: DomainEventsService,
    private readonly carts: CartService,
    private readonly availability: AvailabilityService,
    private readonly shippingRates: ShippingRatesService,
    @Inject(TAX_CALCULATOR) private readonly tax: TaxCalculator,
    private readonly discounts: DiscountsService,
  ) {}

  // -------------------------------------------------------------------------
  // Start / resume
  // -------------------------------------------------------------------------

  async start(shopper: Shopper) {
    let created = false;
    const released: ReleaseResult[] = [];
    const result = await this.prisma.$transaction(async (tx) => {
      const resolved = await this.carts.resolve(tx, shopper, { create: false }, { released });
      if (!resolved.cart) throw new UnprocessableEntityException('Your cart is empty');
      const cart = resolved.cart;
      await this.carts.lock(tx, cart.id);

      let checkout = await tx.checkout.findUnique({
        where: { cartId: cart.id },
        select: checkoutSelect,
      });
      if (!checkout) {
        checkout = await tx.checkout.create({
          data: { cartId: cart.id, email: shopper.customer?.email ?? null },
          select: checkoutSelect,
        });
        created = true;
      }
      const reserve = await this.hold(tx, checkout);
      return { checkout, reserve, cookie: resolved.cookie };
    });

    for (const r of released) this.emitReleased(r, 'cart_changed');
    if (created) {
      this.events.emit('checkout.started', {
        checkoutId: result.checkout.id,
        cartId: result.checkout.cart.id,
      });
    }
    this.emitReserve(result.checkout.id, result.reserve);
    return { checkout: await this.view(result.checkout), cookie: result.cookie };
  }

  async get(shopper: Shopper, id: string) {
    return this.view(await this.load(shopper, id));
  }

  /**
   * Saves the fields, then re-holds stock (extending the hold, or taking it
   * again if it lapsed). The two are separate transactions on purpose: an
   * address is worth keeping even when the stock is gone — the view then
   * says why the order can't be placed.
   */
  async update(shopper: Shopper, id: string, input: UpdateCheckoutInput) {
    const current = await this.load(shopper, id);
    if (current.status !== 'OPEN')
      throw conflict('CHECKOUT_COMPLETED', 'This checkout is complete');

    if (input.shippingRateId) {
      const rules = await this.shippingRates.activeRules();
      if (!rules.some((rule) => rule.id === input.shippingRateId)) {
        throw new UnprocessableEntityException('Unknown shipping rate');
      }
    }

    const data: Prisma.CheckoutUpdateInput = {};
    if (input.email !== undefined) data.email = input.email;
    if (input.shippingAddress !== undefined) data.shippingAddress = input.shippingAddress;
    if (input.billingAddress !== undefined) {
      data.billingAddress = input.billingAddress ?? Prisma.DbNull;
    }
    if (input.shippingRateId !== undefined) {
      data.shippingRate = input.shippingRateId
        ? { connect: { id: input.shippingRateId } }
        : { disconnect: true };
    }
    if (input.discountCode !== undefined) {
      if (input.discountCode === null) {
        data.discountCode = { disconnect: true };
      } else {
        // Checked against the cart as it stands; re-checked on every quote
        // and under the code's lock when the order is placed.
        const row = await this.discounts.findByCode(this.prisma, input.discountCode);
        const priced = await this.price(this.prisma, current);
        const problem = row
          ? discountProblem(toRule(row), {
              subtotal: priced.subtotal,
              now: new Date(),
              usedCount: await this.discounts.usedCount(this.prisma, row.id),
            })
          : { code: 'INACTIVE' as const, message: 'This code is not valid' };
        if (!row || problem) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            code: 'DISCOUNT_INVALID',
            reason: problem!.code,
            message: problem!.message,
          });
        }
        data.discountCode = { connect: { id: row.id } };
      }
    }

    const checkout = await this.prisma.$transaction(async (tx) => {
      await this.carts.lock(tx, current.cart.id);
      const locked = await this.lockCheckout(tx, id);
      if (locked.status !== 'OPEN')
        throw conflict('CHECKOUT_COMPLETED', 'This checkout is complete');
      return tx.checkout.update({ where: { id }, data, select: checkoutSelect });
    });
    this.events.emit('checkout.updated', { checkoutId: id, changed: Object.keys(input) });

    try {
      const reserve = await this.prisma.$transaction(async (tx) => {
        await this.carts.lock(tx, checkout.cart.id);
        await this.lockCheckout(tx, id);
        return this.hold(tx, checkout);
      });
      this.emitReserve(id, reserve);
    } catch (err) {
      if (!(err instanceof ConflictException || err instanceof UnprocessableEntityException)) {
        throw err;
      }
      // The view reports the problem (line problems / no hold).
    }
    return this.view(checkout);
  }

  // -------------------------------------------------------------------------
  // Place order
  // -------------------------------------------------------------------------

  async placeOrder(shopper: Shopper, id: string, idempotencyKey: string, input: PlaceOrderInput) {
    const checkout = await this.load(shopper, id);
    // Scoped to the checkout: two shoppers' keys can never collide, and a key
    // replayed against another checkout is a different request.
    const scopedKey = `${checkout.id}:${idempotencyKey}`;

    const replay = await this.prisma.order.findUnique({
      where: { idempotencyKey: scopedKey },
      select: { id: true },
    });
    if (replay) return { order: await this.orderView(replay.id), replayed: true };
    if (checkout.status !== 'OPEN' || checkout.orderId) {
      throw conflict('CHECKOUT_COMPLETED', 'An order was already placed from this checkout', {
        orderId: checkout.orderId,
      });
    }

    // Quote outside the transaction: the tax calculator may call out to a
    // provider (Stripe Tax in M6), which must never happen under row locks.
    const quote = await this.quote(checkout);
    this.assertPlaceable(checkout, quote);
    if (quote.total!.amountMinor !== input.expectedTotalMinor) {
      throw conflict('TOTAL_CHANGED', 'The total has changed. Review your order.', {
        totalMinor: quote.total!.amountMinor,
      });
    }

    let reserve: ReserveResult | null = null;
    const outcome = await this.prisma.$transaction(
      async (tx) => {
        await this.carts.lock(tx, checkout.cart.id);
        const locked = await this.lockCheckout(tx, id);
        if (locked.orderId) {
          // A concurrent request with this key won the race: same answer.
          const existing = await tx.order.findUnique({
            where: { id: locked.orderId },
            select: { id: true, idempotencyKey: true },
          });
          if (existing?.idempotencyKey === scopedKey) {
            return { orderId: existing.id, replayed: true as const };
          }
          throw conflict('CHECKOUT_COMPLETED', 'An order was already placed from this checkout', {
            orderId: locked.orderId,
          });
        }

        // Re-price under lock. Anything that moved since the quote (a line, a
        // price refresh, the rate) means the shopper didn't see this total.
        const priced = await this.price(tx, checkout);
        const rules = await this.shippingRates.activeRules(tx);
        const options = shippingOptions(rules, priced);
        const shipping = options.find((o) => o.rateId === locked.shippingRateId) ?? null;
        if (fingerprint(priced, shipping, quote.discount) !== quote.fingerprint) {
          throw conflict('CART_CHANGED', 'Your cart changed. Review your order.');
        }

        reserve = await this.reserve(tx, checkout.id, priced);

        // M7: the code is re-checked under its row lock, so a usage limit
        // can't be overrun by checkouts placing at the same moment, and its
        // amount must still be the one the shopper saw.
        let discount: Money = money(0, checkout.cart.currency);
        let lockedCode: DiscountCodeRow | null = null;
        if (quote.discount) {
          lockedCode = await this.discounts.lock(tx, quote.discount.codeId);
          const problem = lockedCode
            ? discountProblem(toRule(lockedCode), {
                subtotal: priced.subtotal,
                now: new Date(),
                usedCount: await this.discounts.usedCount(tx, lockedCode.id),
              })
            : { code: 'INACTIVE' as const, message: 'This code is not valid' };
          if (!lockedCode || problem) {
            throw conflict('DISCOUNT_INVALID', problem!.message, { reason: problem!.code });
          }
          discount = discountAmount(toRule(lockedCode), priced.subtotal);
          if (discount.amountMinor !== quote.discount.amount.amountMinor) {
            throw conflict('TOTAL_CHANGED', 'The total has changed. Review your order.');
          }
        }

        const totals = orderTotals({
          lineTotals: priced.lines.map((l) => l.lineTotal),
          discount,
          shipping: shipping!.amount,
          tax: quote.tax!.tax,
          currency: checkout.cart.currency,
        });
        const order = await tx.order.create({
          data: {
            customerId: checkout.cart.customerId,
            email: locked.email!,
            status: 'PENDING',
            currency: checkout.cart.currency,
            subtotalMinor: totals.subtotal.amountMinor,
            discountMinor: totals.discount.amountMinor,
            discountCode: totals.discount.amountMinor > 0 ? lockedCode!.code : null,
            shippingMinor: totals.shipping.amountMinor,
            taxMinor: totals.tax.amountMinor,
            totalMinor: totals.total.amountMinor,
            taxProvider: quote.tax!.provider,
            taxReference: quote.tax!.reference,
            shippingMethod: shipping!.name,
            shippingAddress: quote.shipTo!,
            billingAddress: (checkout.billingAddress ?? quote.shipTo!) as Prisma.InputJsonValue,
            idempotencyKey: scopedKey,
            placedAt: new Date(),
            lines: {
              create: priced.lines.map((line) => ({
                variantId: line.variantId,
                title: line.title,
                sku: line.sku,
                optionsSnapshot: line.options,
                quantity: line.quantity,
                unitPriceMinor: line.unitPrice.amountMinor,
                totalMinor: line.lineTotal.amountMinor,
                currency: line.unitPrice.currency,
              })),
            },
          },
          select: { id: true, orderNumber: true, totalMinor: true, currency: true },
        });
        if (lockedCode && totals.discount.amountMinor > 0) {
          await tx.discountRedemption.create({
            data: {
              discountCodeId: lockedCode.id,
              orderId: order.id,
              amountMinor: totals.discount.amountMinor,
              currency: totals.discount.currency,
            },
          });
        }
        await attachToOrder(tx, {
          checkoutId: checkout.id,
          orderId: order.id,
          expiresAt: minutesFromNow(ORDER_PAYMENT_WINDOW_MINUTES),
        });
        await tx.checkout.update({
          where: { id: checkout.id },
          data: { status: 'COMPLETED', orderId: order.id },
        });
        await tx.cart.update({ where: { id: checkout.cart.id }, data: { status: 'CONVERTED' } });
        const redeemed =
          lockedCode && totals.discount.amountMinor > 0
            ? { id: lockedCode.id, code: lockedCode.code, amount: totals.discount }
            : null;
        return { orderId: order.id, replayed: false as const, order, redeemed };
      },
      { timeout: 15_000 },
    );

    if (!outcome.replayed) {
      if (reserve) this.emitReserve(checkout.id, reserve);
      this.events.emit('order.created', {
        orderId: outcome.order.id,
        orderNumber: outcome.order.orderNumber,
        checkoutId: checkout.id,
        customerId: checkout.cart.customerId,
        totalMinor: outcome.order.totalMinor,
        currency: outcome.order.currency,
      });
      if (outcome.redeemed) {
        this.events.emit('discount.redeemed', {
          discountCodeId: outcome.redeemed.id,
          code: outcome.redeemed.code,
          orderId: outcome.order.id,
          amountMinor: outcome.redeemed.amount.amountMinor,
          currency: outcome.redeemed.amount.currency,
        });
      }
    }
    return { order: await this.orderView(outcome.orderId), replayed: outcome.replayed };
  }

  // -------------------------------------------------------------------------
  // Expiry (worker job, every minute)
  // -------------------------------------------------------------------------

  /**
   * Releases checkout holds past their expiry, and cancels PENDING orders
   * unpaid after ORDER_PAYMENT_WINDOW_MINUTES, giving their stock back in the
   * same transaction as the status change.
   */
  async expireReservations(now = new Date()) {
    let releasedUnits = 0;
    for (;;) {
      const released = await this.prisma.$transaction((tx) => releaseExpired(tx, now, SWEEP_BATCH));
      if (released.units > 0) {
        this.emitReleased(released, 'expired');
        releasedUnits += released.units;
      }
      if (released.reservationIds.length < SWEEP_BATCH) break;
    }

    const cutoff = new Date(now.getTime() - ORDER_PAYMENT_WINDOW_MINUTES * 60_000);
    let cancelledOrders = 0;
    for (;;) {
      const batch = await this.prisma.$transaction(async (tx) => {
        const orders = await tx.$queryRaw<Array<{ id: string; order_number: number }>>`
          SELECT id, order_number FROM orders
          WHERE status = 'PENDING' AND placed_at < ${cutoff}
          ORDER BY placed_at, id
          LIMIT ${SWEEP_BATCH}
          FOR UPDATE SKIP LOCKED`;
        if (orders.length === 0) return { orders, released: null };
        const released = await releaseForOrders(
          tx,
          orders.map((o) => o.id),
          'order_cancelled',
        );
        await tx.order.updateMany({
          where: { id: { in: orders.map((o) => o.id) }, status: 'PENDING' },
          data: { status: 'CANCELLED', cancelledAt: now },
        });
        return { orders, released };
      });
      for (const order of batch.orders) {
        this.events.emit('order.cancelled', {
          orderId: order.id,
          orderNumber: order.order_number,
          reason: 'payment_timeout',
        });
      }
      if (batch.released && batch.released.units > 0) {
        this.emitReleased(batch.released, 'order_cancelled');
        releasedUnits += batch.released.units;
      }
      cancelledOrders += batch.orders.length;
      if (batch.orders.length < SWEEP_BATCH) break;
    }
    if (releasedUnits || cancelledOrders) {
      this.logger.log(
        `Released ${releasedUnits} reserved units; cancelled ${cancelledOrders} unpaid orders`,
      );
    }
    return { releasedUnits, cancelledOrders };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /** The checkout, if this shopper owns its cart. Otherwise 404 — never 403. */
  private async load(shopper: Shopper, id: string): Promise<CheckoutRow> {
    const checkout = await this.prisma.checkout.findUnique({
      where: { id },
      select: checkoutSelect,
    });
    if (!checkout || !this.carts.owns(shopper, checkout.cart)) {
      throw new NotFoundException('Checkout not found');
    }
    return checkout;
  }

  private async lockCheckout(tx: Tx, id: string) {
    const rows = await tx.$queryRaw<
      Array<{
        status: 'OPEN' | 'COMPLETED';
        order_id: string | null;
        email: string | null;
        shipping_rate_id: string | null;
      }>
    >`SELECT status, order_id, email, shipping_rate_id FROM checkouts WHERE id = ${id} FOR UPDATE`;
    const row = rows[0];
    if (!row) throw new NotFoundException('Checkout not found');
    return {
      status: row.status,
      orderId: row.order_id,
      email: row.email,
      shippingRateId: row.shipping_rate_id,
    };
  }

  private cartLines(tx: Tx | PrismaService, cartId: string) {
    return tx.cartLine.findMany({
      where: { cartId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      include: cartLineInclude,
    });
  }

  /** Validates the cart against the snapshot, then holds its stock. Caller holds the cart lock. */
  private async hold(tx: Tx, checkout: CheckoutRow): Promise<ReserveResult> {
    const priced = await this.price(tx, checkout);
    if (priced.lines.length === 0) throw new UnprocessableEntityException('Your cart is empty');
    return this.reserve(tx, checkout.id, priced);
  }

  /**
   * Prices the checkout's cart from the snapshot, counting the units this
   * checkout already holds as available to it. All reads use `client`, so
   * inside a transaction a request needs exactly one pooled connection.
   */
  private async price(client: Tx | PrismaService, checkout: CheckoutRow): Promise<PricedCart> {
    const [lines, holds] = await Promise.all([
      this.cartLines(client, checkout.cart.id),
      client.inventoryReservation.findMany({
        where: { checkoutId: checkout.id, status: 'ACTIVE' },
        select: { variantId: true, quantity: true },
      }),
    ]);
    const snapshots = await this.availability.forVariants(
      lines.map((l) => l.variantId),
      client,
    );
    return priceCart(lines, snapshots, checkout.cart.currency, heldByVariant(holds));
  }

  private async reserve(tx: Tx, checkoutId: string, priced: PricedCart): Promise<ReserveResult> {
    if (!priced.purchasable) {
      throw conflict('CART_PROBLEMS', 'Some items in your cart can’t be bought as they are', {
        lines: priced.lines.filter((l) => l.problem).map(pricedLineView),
      });
    }
    const items = await tx.inventoryItem.findMany({
      where: { variantId: { in: priced.lines.map((l) => l.variantId) } },
      select: { variantId: true, tracked: true },
    });
    const tracked = new Set(items.filter((i) => i.tracked).map((i) => i.variantId));
    try {
      return await reserveForCheckout(tx, {
        checkoutId,
        lines: priced.lines.map((l) => ({ variantId: l.variantId, quantity: l.quantity })),
        trackedVariantIds: tracked,
        expiresAt: minutesFromNow(CHECKOUT_RESERVATION_MINUTES),
      });
    } catch (err) {
      if (err instanceof InsufficientStockError) {
        const skus = new Map(priced.lines.map((l) => [l.variantId, l.sku]));
        throw conflict('OUT_OF_STOCK', 'Some items just sold out', {
          shortages: err.shortages.map((s) => ({ ...s, sku: skus.get(s.variantId) })),
        });
      }
      throw err;
    }
  }

  private async quote(checkout: CheckoutRow): Promise<Quote> {
    const priced = await this.price(this.prisma, checkout);
    const options = shippingOptions(await this.shippingRates.activeRules(), priced);
    const shipping = options.find((o) => o.rateId === checkout.shippingRateId) ?? null;
    const parsedAddress = usAddressSchema.safeParse(checkout.shippingAddress);
    const shipTo = parsedAddress.success ? parsedAddress.data : null;

    const { discount, discountError } = await this.quoteDiscount(checkout, priced);
    // The tax provider is asked about what each line really costs: the
    // discount spread over the lines in proportion (exact to the cent).
    const lineAmounts = discount
      ? allocate(
          discount.amount,
          priced.lines.map((l) => l.lineTotal),
        ).map((share, i) => ({
          ...priced.lines[i]!,
          taxable: subtract(priced.lines[i]!.lineTotal, share),
        }))
      : priced.lines.map((l) => ({ ...l, taxable: l.lineTotal }));

    let tax: TaxResult | null = null;
    let taxError: Quote['taxError'] = null;
    let total: Money | null = null;
    if (priced.purchasable && shipping && shipTo) {
      try {
        tax = await this.calculateTax({
          scope: checkout.id,
          currency: checkout.cart.currency,
          lines: lineAmounts.map((l) => ({
            variantId: l.variantId,
            sku: l.sku,
            quantity: l.quantity,
            amount: l.taxable,
          })),
          shipping: shipping.amount,
          shipTo,
        });
      } catch (err) {
        taxError = err instanceof TaxAddressError ? 'TAX_ADDRESS_INVALID' : 'TAX_UNAVAILABLE';
      }
    }
    if (tax && shipping) {
      total = orderTotals({
        lineTotals: priced.lines.map((l) => l.lineTotal),
        discount: discount?.amount,
        shipping: shipping.amount,
        tax: tax.tax,
        currency: checkout.cart.currency,
      }).total;
    }
    return {
      priced,
      options,
      shipping,
      shipTo,
      tax,
      taxError,
      discount,
      discountError,
      total,
      fingerprint: fingerprint(priced, shipping, discount),
    };
  }

  /** The applied code, evaluated against this cart now (M7). */
  private async quoteDiscount(
    checkout: CheckoutRow,
    priced: PricedCart,
  ): Promise<Pick<Quote, 'discount' | 'discountError'>> {
    if (!checkout.discountCodeId) return { discount: null, discountError: null };
    const row = await this.discounts.findById(this.prisma, checkout.discountCodeId);
    if (!row) {
      return {
        discount: null,
        discountError: { code: 'INACTIVE', message: 'This code is not valid' },
      };
    }
    const problem = discountProblem(toRule(row), {
      subtotal: priced.subtotal,
      now: new Date(),
      usedCount: await this.discounts.usedCount(this.prisma, row.id),
    });
    if (problem) return { discount: null, discountError: problem };
    const amount = discountAmount(toRule(row), priced.subtotal);
    if (amount.amountMinor === 0) return { discount: null, discountError: null };
    return { discount: { codeId: row.id, code: row.code, amount }, discountError: null };
  }

  /** The tax call, logged on failure by kind and message only (never the request: it holds the address). */
  private async calculateTax(request: TaxRequest): Promise<TaxResult> {
    try {
      return await this.tax.calculate(request);
    } catch (err) {
      const name = err instanceof Error ? err.name : 'unknown';
      this.logger.warn(`Tax calculation failed for checkout ${request.scope}: ${name}`);
      throw err;
    }
  }

  private assertPlaceable(checkout: CheckoutRow, quote: Quote): void {
    const missing: string[] = [];
    if (!checkout.email) missing.push('email');
    if (!quote.shipTo) missing.push('shippingAddress');
    if (!quote.shipping) missing.push('shippingRateId');
    if (missing.length) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        code: 'CHECKOUT_INCOMPLETE',
        message: `Missing: ${missing.join(', ')}`,
        missing,
      });
    }
    if (!quote.priced.purchasable) {
      throw conflict('CART_PROBLEMS', 'Some items in your cart can’t be bought as they are', {
        lines: quote.priced.lines.filter((l) => l.problem).map(pricedLineView),
      });
    }
    if (quote.taxError === 'TAX_ADDRESS_INVALID') {
      throw new UnprocessableEntityException({
        statusCode: 422,
        code: 'TAX_ADDRESS_INVALID',
        message: 'Tax can’t be calculated for this shipping address. Check it and try again.',
      });
    }
    if (quote.discountError) {
      throw conflict('DISCOUNT_INVALID', quote.discountError.message, {
        reason: quote.discountError.code,
      });
    }
    if (quote.taxError || !quote.tax || !quote.total) {
      throw new ServiceUnavailableException({
        statusCode: 503,
        code: 'TAX_UNAVAILABLE',
        message: 'Tax can’t be calculated right now. Please try again in a moment.',
      });
    }
    if (quote.total.amountMinor < MIN_CHARGE_MINOR) {
      // The payment provider can't charge less than this, so the order could
      // never be paid (M7: reachable once a discount covers nearly everything).
      throw new UnprocessableEntityException({
        statusCode: 422,
        code: 'TOTAL_BELOW_MINIMUM',
        message: `Orders must total at least ${MIN_CHARGE_MINOR} cents to be paid`,
        minimumMinor: MIN_CHARGE_MINOR,
      });
    }
  }

  private async view(checkout: CheckoutRow) {
    const [quote, holds] = await Promise.all([
      this.quote(checkout),
      this.prisma.inventoryReservation.findMany({
        where: { checkoutId: checkout.id, status: 'ACTIVE' },
        select: { quantity: true, expiresAt: true },
      }),
    ]);
    const expiresAt = holds.length
      ? new Date(Math.min(...holds.map((h) => h.expiresAt.getTime())))
      : null;
    return {
      id: checkout.id,
      status: checkout.status,
      orderId: checkout.orderId,
      // The placing shopper's way back to their order (M8 payment return URL).
      orderStatusPath: checkout.orderId ? orderStatusPath(checkout.orderId) : null,
      email: checkout.email,
      shippingAddress: checkout.shippingAddress,
      billingAddress: checkout.billingAddress,
      shippingRateId: quote.shipping ? checkout.shippingRateId : null,
      currency: checkout.cart.currency,
      lines: quote.priced.lines.map(pricedLineView),
      purchasable: quote.priced.purchasable,
      subtotalMinor: quote.priced.subtotal.amountMinor,
      shippingOptions: quote.options.map((o) => ({
        rateId: o.rateId,
        name: o.name,
        amountMinor: o.amount.amountMinor,
      })),
      shippingMinor: quote.shipping?.amount.amountMinor ?? null,
      taxMinor: quote.tax?.tax.amountMinor ?? null,
      taxError: quote.taxError,
      discount: quote.discount
        ? { code: quote.discount.code, amountMinor: quote.discount.amount.amountMinor }
        : null,
      discountError: quote.discountError,
      totalMinor: quote.total?.amountMinor ?? null,
      belowMinimum: quote.total !== null && quote.total.amountMinor < MIN_CHARGE_MINOR,
      reservation: {
        heldUnits: holds.reduce((sum, h) => sum + h.quantity, 0),
        expiresAt,
        expired: expiresAt !== null && expiresAt.getTime() < Date.now(),
      },
    };
  }

  async orderView(orderId: string) {
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: {
        id: true,
        orderNumber: true,
        status: true,
        email: true,
        currency: true,
        subtotalMinor: true,
        discountMinor: true,
        discountCode: true,
        shippingMinor: true,
        taxMinor: true,
        totalMinor: true,
        shippingMethod: true,
        shippingAddress: true,
        placedAt: true,
        lines: {
          orderBy: { createdAt: 'asc' },
          select: {
            variantId: true,
            sku: true,
            title: true,
            optionsSnapshot: true,
            quantity: true,
            unitPriceMinor: true,
            totalMinor: true,
          },
        },
      },
    });
    return {
      ...order,
      statusPath: orderStatusPath(order.id),
      paymentDueBy: order.placedAt
        ? new Date(order.placedAt.getTime() + ORDER_PAYMENT_WINDOW_MINUTES * 60_000)
        : null,
    };
  }

  private emitReserve(checkoutId: string, reserve: ReserveResult): void {
    if (reserve.released.units > 0) this.emitReleased(reserve.released, 'rereserved');
    if (reserve.reservedUnits > 0) {
      this.events.emit('inventory.reserved', {
        checkoutId,
        variantIds: reserve.reservedVariantIds,
        units: reserve.reservedUnits,
      });
    }
  }

  private emitReleased(
    released: ReleaseResult,
    reason: 'cart_changed' | 'expired' | 'rereserved' | 'order_cancelled',
  ): void {
    this.events.emit('inventory.released', {
      variantIds: released.variantIds,
      units: released.units,
      reason,
      checkoutIds: released.checkoutIds,
    });
  }
}

function minutesFromNow(minutes: number): Date {
  return new Date(Date.now() + minutes * 60_000);
}

function fingerprint(
  priced: PricedCart,
  shipping: ShippingOption | null,
  discount: Quote['discount'],
): string {
  return JSON.stringify([
    discount ? [discount.codeId, discount.amount.amountMinor] : null,
    priced.lines.map((l) => [
      l.variantId,
      l.quantity,
      l.unitPrice.amountMinor,
      l.problem?.code ?? null,
    ]),
    shipping ? [shipping.rateId, shipping.amount.amountMinor] : null,
  ]);
}
