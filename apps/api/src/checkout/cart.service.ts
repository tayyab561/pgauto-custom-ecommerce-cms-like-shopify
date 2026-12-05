import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import type { Prisma } from '@pgautohub/db';
import {
  type Actor,
  type AddCartLineInput,
  type ListCartsQuery,
  MAX_CART_LINES,
  MAX_LINE_QUANTITY,
  add,
  money,
  multiply,
} from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AvailabilityService } from '../inventory/availability.service';
import { type ReleaseResult, releaseForCheckout } from '../inventory/inventory-reservations';
import {
  cartLineInclude,
  heldByVariant,
  lineProblem,
  priceCart,
  pricedLineView,
  withHeld,
} from './cart-pricing';
import type { Shopper } from './shopper';

type Tx = Prisma.TransactionClient;

const STORE_CURRENCY = 'USD';

type CartRow = { id: string; token: string; customerId: string | null; currency: string };

/** What a cart write did besides the line change, for events after commit. */
interface SideEffects {
  created?: { cartId: string; customerId: string | null };
  merged?: { fromCartId: string; intoCartId: string; customerId: string };
  released: ReleaseResult[];
}

export interface ResolvedCart {
  cart: CartRow | null;
  /** Cart cookie to set (token), clear (null), or leave alone (undefined). */
  cookie: string | null | undefined;
}

/**
 * Shopper carts (M5).
 *
 * - Ownership: a customer's cart is found by their session; a guest cart by
 *   its token, and only while it belongs to no customer. Nothing here takes a
 *   cart id from the client, so one shopper can't name another's cart.
 * - Prices and availability come from AvailabilityService.forVariants only.
 *   A line stores the price it was added at so a later change is visible;
 *   totals always use the current snapshot price.
 * - Every write locks the cart row first, so concurrent edits of one cart
 *   (and checkout operations on it) serialize. A change to a cart with an
 *   open checkout gives that checkout's reserved stock back: the
 *   reservation no longer matches what will be bought.
 */
@Injectable()
export class CartService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly events: DomainEventsService,
    private readonly availability: AvailabilityService,
  ) {}

  // -------------------------------------------------------------------------
  // Resolution and ownership
  // -------------------------------------------------------------------------

  /**
   * The shopper's ACTIVE cart, creating it when `create` is set. A customer
   * holding a guest cart token gets the guest cart merged into theirs (or
   * claimed, if they have none) — lazily, on their next cart request.
   */
  async resolve(
    tx: Tx,
    shopper: Shopper,
    options: { create: boolean },
    effects: SideEffects,
  ): Promise<ResolvedCart> {
    if (shopper.customer) {
      const customerId = shopper.customer.id;
      const guest = shopper.cartToken ? await this.lockGuestCart(tx, shopper.cartToken) : null;
      let mine = await tx.cart.findFirst({
        where: { customerId, status: 'ACTIVE' },
        orderBy: { updatedAt: 'desc' },
        select: { id: true, token: true, customerId: true, currency: true },
      });

      if (guest && !mine) {
        mine = await tx.cart.update({
          where: { id: guest.id },
          data: { customerId },
          select: { id: true, token: true, customerId: true, currency: true },
        });
      } else if (guest && mine) {
        await this.lock(tx, mine.id);
        await this.mergeInto(tx, guest.id, mine.id, effects);
        effects.merged = { fromCartId: guest.id, intoCartId: mine.id, customerId };
      }
      if (!mine && options.create) {
        mine = await this.createCart(tx, customerId);
        effects.created = { cartId: mine.id, customerId };
      }
      // A customer's cart is found by session; a guest token is now useless.
      return { cart: mine, cookie: shopper.cartToken ? null : undefined };
    }

    let cart = shopper.cartToken
      ? await tx.cart.findFirst({
          where: { token: shopper.cartToken, customerId: null, status: 'ACTIVE' },
          select: { id: true, token: true, customerId: true, currency: true },
        })
      : null;
    if (!cart && options.create) {
      cart = await this.createCart(tx, null);
      effects.created = { cartId: cart.id, customerId: null };
      return { cart, cookie: cart.token };
    }
    return { cart, cookie: undefined };
  }

  /** Can this shopper act on this cart? Used by checkout routes that take an id. */
  owns(shopper: Shopper, cart: { customerId: string | null; token: string }): boolean {
    if (cart.customerId !== null) return shopper.customer?.id === cart.customerId;
    return shopper.cartToken !== null && shopper.cartToken === cart.token;
  }

  async lock(tx: Tx, cartId: string): Promise<void> {
    await tx.$queryRaw`SELECT id FROM carts WHERE id = ${cartId} FOR UPDATE`;
  }

  private async lockGuestCart(tx: Tx, token: string) {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM carts
      WHERE token = ${token} AND customer_id IS NULL AND status = 'ACTIVE'
      FOR UPDATE`;
    return rows[0] ?? null;
  }

  private createCart(tx: Tx, customerId: string | null) {
    return tx.cart.create({
      // 256 bits from the CSPRNG: the token is a bearer secret for a guest cart.
      data: { token: randomBytes(32).toString('base64url'), customerId, currency: STORE_CURRENCY },
      select: { id: true, token: true, customerId: true, currency: true },
    });
  }

  private async mergeInto(tx: Tx, fromId: string, intoId: string, effects: SideEffects) {
    const [from, into] = await Promise.all([
      tx.cartLine.findMany({ where: { cartId: fromId } }),
      tx.cartLine.findMany({ where: { cartId: intoId } }),
    ]);
    const existing = new Map(into.map((line) => [line.variantId, line]));
    for (const line of from) {
      const current = existing.get(line.variantId);
      if (current) {
        await tx.cartLine.update({
          where: { id: current.id },
          data: { quantity: Math.min(MAX_LINE_QUANTITY, current.quantity + line.quantity) },
        });
      } else if (existing.size < MAX_CART_LINES) {
        await tx.cartLine.create({
          data: {
            cartId: intoId,
            variantId: line.variantId,
            quantity: line.quantity,
            unitPriceMinor: line.unitPriceMinor,
            currency: line.currency,
          },
        });
        existing.set(line.variantId, line);
      }
    }
    await tx.cart.update({ where: { id: fromId }, data: { status: 'MERGED' } });
    effects.released.push(...(await this.releaseOpenCheckout(tx, fromId)));
    effects.released.push(...(await this.releaseOpenCheckout(tx, intoId)));
  }

  /** Gives back the reservations of the cart's open checkout, if any. */
  async releaseOpenCheckout(tx: Tx, cartId: string): Promise<ReleaseResult[]> {
    const checkout = await tx.checkout.findUnique({
      where: { cartId },
      select: { id: true, status: true },
    });
    if (!checkout || checkout.status !== 'OPEN') return [];
    const released = await releaseForCheckout(tx, checkout.id, 'cart_changed');
    return released.units > 0 ? [released] : [];
  }

  private emitEffects(effects: SideEffects): void {
    if (effects.created) this.events.emit('cart.created', effects.created);
    if (effects.merged) this.events.emit('cart.merged', effects.merged);
    for (const released of effects.released) {
      this.events.emit('inventory.released', {
        variantIds: released.variantIds,
        units: released.units,
        reason: 'cart_changed',
        checkoutIds: released.checkoutIds,
      });
    }
  }

  // -------------------------------------------------------------------------
  // Reads
  // -------------------------------------------------------------------------

  async view(shopper: Shopper) {
    const effects: SideEffects = { released: [] };
    const resolved = await this.prisma.$transaction((tx) =>
      this.resolve(tx, shopper, { create: false }, effects),
    );
    this.emitEffects(effects);
    return {
      cart: resolved.cart ? await this.render(resolved.cart) : null,
      cookie: resolved.cookie,
    };
  }

  /** Lines + snapshot prices + open checkout id, in a fixed number of queries. */
  async render(cart: CartRow) {
    const [lines, checkout, holds] = await Promise.all([
      this.prisma.cartLine.findMany({
        where: { cartId: cart.id },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        include: cartLineInclude,
      }),
      this.prisma.checkout.findUnique({
        where: { cartId: cart.id },
        select: { id: true, status: true },
      }),
      this.openCheckoutHolds(this.prisma, cart.id),
    ]);
    const snapshots = await this.availability.forVariants(lines.map((line) => line.variantId));
    const priced = priceCart(lines, snapshots, cart.currency, holds);
    return {
      id: cart.id,
      currency: cart.currency,
      lines: priced.lines.map(pricedLineView),
      itemCount: priced.lines.reduce((sum, line) => sum + line.quantity, 0),
      subtotalMinor: priced.subtotal.amountMinor,
      purchasable: priced.purchasable,
      checkoutId: checkout?.status === 'OPEN' ? checkout.id : null,
    };
  }

  // -------------------------------------------------------------------------
  // Writes
  // -------------------------------------------------------------------------

  /** Adds `quantity` to the variant's line (creating it). The total is validated. */
  addLine(shopper: Shopper, input: AddCartLineInput) {
    return this.changeLine(shopper, input.variantId, (current) => current + input.quantity);
  }

  /** Sets the variant's line to exactly `quantity`. */
  setLine(shopper: Shopper, variantId: string, quantity: number) {
    return this.changeLine(shopper, variantId, () => quantity, { mustExist: true });
  }

  async removeLine(shopper: Shopper, variantId: string) {
    const effects: SideEffects = { released: [] };
    const result = await this.prisma.$transaction(async (tx) => {
      const resolved = await this.resolve(tx, shopper, { create: false }, effects);
      if (!resolved.cart) throw new NotFoundException('No cart');
      await this.lock(tx, resolved.cart.id);
      const line = await tx.cartLine.findUnique({
        where: { cartId_variantId: { cartId: resolved.cart.id, variantId } },
      });
      if (!line) throw new NotFoundException('That item is not in the cart');
      await tx.cartLine.delete({ where: { id: line.id } });
      await tx.cart.update({ where: { id: resolved.cart.id }, data: { updatedAt: new Date() } });
      effects.released.push(...(await this.releaseOpenCheckout(tx, resolved.cart.id)));
      return { ...resolved, cart: resolved.cart, fromQuantity: line.quantity };
    });
    this.emitEffects(effects);
    this.events.emit('cart.line_changed', {
      cartId: result.cart.id,
      variantId,
      fromQuantity: result.fromQuantity,
      toQuantity: 0,
    });
    return { cart: await this.render(result.cart), cookie: result.cookie };
  }

  /** Units the cart's open checkout holds, per variant (for `withHeld`). */
  async openCheckoutHolds(client: Tx | PrismaService, cartId: string) {
    const rows = await client.inventoryReservation.findMany({
      where: { status: 'ACTIVE', orderId: null, checkout: { cartId, status: 'OPEN' } },
      select: { variantId: true, quantity: true },
    });
    return heldByVariant(rows);
  }

  private async changeLine(
    shopper: Shopper,
    variantId: string,
    next: (current: number) => number,
    options: { mustExist?: boolean } = {},
  ) {
    const effects: SideEffects = { released: [] };

    const result = await this.prisma.$transaction(async (tx) => {
      const resolved = await this.resolve(tx, shopper, { create: !options.mustExist }, effects);
      if (!resolved.cart) throw new NotFoundException('No cart');
      const cart = resolved.cart;
      await this.lock(tx, cart.id);

      const line = await tx.cartLine.findUnique({
        where: { cartId_variantId: { cartId: cart.id, variantId } },
      });
      if (!line && options.mustExist) throw new NotFoundException('That item is not in the cart');
      const fromQuantity = line?.quantity ?? 0;
      const toQuantity = next(fromQuantity);
      // Read inside the transaction (one pooled connection per request), with
      // the units this cart's own checkout holds counted as available to it.
      const holds = await this.openCheckoutHolds(tx, cart.id);
      const stored = (await this.availability.forVariants([variantId], tx)).get(variantId)!;
      const snapshot = withHeld(stored, holds.get(variantId) ?? 0);
      if (toQuantity === fromQuantity) {
        throw new BadRequestException(`The cart already holds ${toQuantity}`);
      }
      if (toQuantity > MAX_LINE_QUANTITY) {
        throw new UnprocessableEntityException({
          message: `At most ${MAX_LINE_QUANTITY} per line`,
          code: 'QUANTITY_RULE',
        });
      }
      // The quantity rule and stock are checked against the snapshot: the
      // same row the product page rendered. Status problems are 409 (the
      // world changed), rule problems 422 (the request is wrong).
      const problem = lineProblem(snapshot, toQuantity, cart.currency);
      if (problem) {
        const status =
          problem.code === 'QUANTITY_RULE' ? UnprocessableEntityException : ConflictException;
        throw new status({ message: problem.message, code: problem.code });
      }

      if (line) {
        await tx.cartLine.update({
          where: { id: line.id },
          data: { quantity: toQuantity, unitPriceMinor: snapshot.priceMinor },
        });
      } else {
        const count = await tx.cartLine.count({ where: { cartId: cart.id } });
        if (count >= MAX_CART_LINES) {
          throw new UnprocessableEntityException(`A cart holds at most ${MAX_CART_LINES} items`);
        }
        await tx.cartLine.create({
          data: {
            cartId: cart.id,
            variantId,
            quantity: toQuantity,
            unitPriceMinor: snapshot.priceMinor,
            currency: snapshot.currency,
          },
        });
      }
      await tx.cart.update({ where: { id: cart.id }, data: { updatedAt: new Date() } });
      effects.released.push(...(await this.releaseOpenCheckout(tx, cart.id)));
      return { cart, cookie: resolved.cookie, fromQuantity, toQuantity };
    });

    this.emitEffects(effects);
    this.events.emit('cart.line_changed', {
      cartId: result.cart.id,
      variantId,
      fromQuantity: result.fromQuantity,
      toQuantity: result.toQuantity,
    });
    return { cart: await this.render(result.cart), cookie: result.cookie };
  }

  // -------------------------------------------------------------------------
  // Admin
  // -------------------------------------------------------------------------

  /**
   * Captured carts, newest activity first (ADR 0002: capture carts in v1, the
   * abandoned-cart email flow is v2). Totals here are at the prices the lines
   * were added at — a record of intent, not a quote.
   */
  async list(actor: Actor, query: ListCartsQuery) {
    this.authz.require(actor, 'customer:read');
    const where: Prisma.CartWhereInput = query.status ? { status: query.status } : {};
    const [total, carts] = await this.prisma.$transaction([
      this.prisma.cart.count({ where }),
      this.prisma.cart.findMany({
        where,
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        skip: (query.page - 1) * query.perPage,
        take: query.perPage,
        select: {
          id: true,
          status: true,
          currency: true,
          createdAt: true,
          updatedAt: true,
          customer: { select: { id: true, email: true } },
          lines: { select: { quantity: true, unitPriceMinor: true, currency: true } },
        },
      }),
    ]);
    return {
      items: carts.map(({ lines, ...cart }) => ({
        ...cart,
        lineCount: lines.length,
        itemCount: lines.reduce((sum, line) => sum + line.quantity, 0),
        valueMinor: lines.reduce(
          (sum, line) =>
            add(sum, multiply(money(line.unitPriceMinor, line.currency), line.quantity)),
          money(0, cart.currency),
        ).amountMinor,
      })),
      total,
      page: query.page,
      perPage: query.perPage,
    };
  }
}
