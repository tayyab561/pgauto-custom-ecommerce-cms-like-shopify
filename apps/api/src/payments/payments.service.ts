import {
  BadGatewayException,
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@pgautohub/db';
import {
  JOB_NAMES,
  ORDER_PAYMENT_WINDOW_MINUTES,
  QUEUE_NAMES,
  type Actor,
  type ListPaymentsQuery,
  type RefundReason,
  money,
  systemActor,
} from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AuthzService } from '../common/authz.service';
import { QueueService } from '../common/queue.service';
import { CartService } from '../checkout/cart.service';
import type { Shopper } from '../checkout/shopper';
import { TAX_CALCULATOR, type TaxCalculator } from '../checkout/tax';
import {
  InsufficientStockError,
  attachToOrder,
  commitForOrder,
  releaseForOrders,
  reserveForCheckout,
} from '../inventory/inventory-reservations';
import { recordSale } from '../inventory/inventory-ledger';
import { EmailService } from '../email/email.service';
import { queueEmail } from '../email/email-outbox';
import { refundIssuedEmail } from '../email/email-templates';
import { orderStatusUrl } from '../email/email-config';
import { onOrderPaid } from '../orders/order-paid';
import {
  type GatewayEvent,
  type GatewayRefundStatus,
  type PaymentGateway,
  GatewayError,
  PAYMENT_GATEWAY,
  WebhookPayloadError,
  WebhookSignatureError,
} from './payment-gateway';

type Tx = Prisma.TransactionClient;

/** Rows per reconcile pass and kind: one pass stays short; the next minute takes the rest. */
const RECONCILE_BATCH = 50;

const conflict = (code: string, message: string, extra: object = {}) =>
  new ConflictException({ statusCode: 409, code, message, ...extra });

interface LockedOrder {
  id: string;
  order_number: number;
  status: string;
  total_minor: number;
  currency: string;
  tax_reference: string | null;
}

interface LockedPayment {
  id: string;
  order_id: string;
  status: string;
  amount_minor: number;
  currency: string;
}

/** What a webhook did, recorded on its payment_webhook_events row. */
type Outcome =
  | 'paid'
  | 'late_paid'
  | 'late_refund'
  | 'duplicate_refund'
  | 'amount_mismatch'
  | 'already_processed'
  | 'cancelled'
  | 'failed_attempt'
  | 'refund_updated'
  | 'dashboard_refund'
  | 'dispute_recorded'
  | 'unknown_payment'
  | 'unknown_refund'
  | 'ignored';

export interface WebhookResult {
  outcome: Outcome | 'replayed';
}

/** Work to do after the transaction commits: events, and whether the reconcile / email jobs are due. */
interface AfterCommit {
  emit: Array<() => void>;
  reconcile: boolean;
  email: boolean;
}

/** Order statuses a full refund turns into REFUNDED. */
const REFUNDABLE_ORDER_STATUSES = ['PAID', 'PARTIALLY_FULFILLED', 'FULFILLED'];

/**
 * Payments (M6): the step between a PENDING order holding stock and a PAID
 * order whose stock is sold.
 *
 *   POST /checkouts/:id/payment  — a PaymentIntent for the order's total (server-side amount only)
 *   POST /webhooks/:gateway      — signature-verified, exactly-once event intake
 *   payments.reconcile job       — refunds, voids and tax records (gateway calls, never in a request)
 *
 * Exactly-once: each webhook event inserts its (gateway, event_id) row in the
 * same transaction as its effect. A replay finds the row and does nothing; a
 * concurrent duplicate waits on the unique index until the first commits,
 * then does nothing. On top of that every effect is guarded by state (only a
 * PENDING order becomes PAID, under its row lock), so two different events
 * for one payment can't commit stock twice either.
 *
 * Paying commits the order's reservations: `reserved` falls in
 * inventory-reservations.ts and `on_hand` falls by the same units through a
 * SALE ledger row in inventory-ledger.ts, in one transaction with the order
 * becoming PAID.
 *
 * A payment that arrives for an order the sweep already CANCELLED (unpaid
 * after the payment window) re-reserves the order's lines and completes it if
 * the stock is still there; otherwise the money is refunded automatically.
 */
@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);
  private readonly actor = systemActor('payment-webhook');

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: DomainEventsService,
    private readonly authz: AuthzService,
    private readonly queue: QueueService,
    private readonly carts: CartService,
    @Inject(PAYMENT_GATEWAY) private readonly gateway: PaymentGateway,
    @Inject(TAX_CALCULATOR) private readonly tax: TaxCalculator,
    private readonly email: EmailService,
  ) {}

  // -------------------------------------------------------------------------
  // Shopper: start paying for a placed order
  // -------------------------------------------------------------------------

  /**
   * Creates (or returns) the PaymentIntent for the order placed from this
   * checkout. The amount is the order's stored total; nothing in the request
   * can change it. Idempotent: the gateway call carries a key derived from
   * the order, so retries and double clicks get the same intent.
   */
  async createForCheckout(shopper: Shopper, checkoutId: string) {
    const checkout = await this.prisma.checkout.findUnique({
      where: { id: checkoutId },
      select: {
        id: true,
        orderId: true,
        cart: { select: { id: true, token: true, customerId: true, currency: true } },
      },
    });
    if (!checkout || !this.carts.owns(shopper, checkout.cart)) {
      throw new NotFoundException('Checkout not found');
    }
    if (!checkout.orderId) {
      throw conflict('ORDER_NOT_PLACED', 'Place the order before paying for it');
    }
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: checkout.orderId },
      select: {
        id: true,
        orderNumber: true,
        status: true,
        email: true,
        totalMinor: true,
        currency: true,
        taxReference: true,
        placedAt: true,
      },
    });
    if (order.status === 'PAID') {
      throw conflict('ORDER_ALREADY_PAID', 'This order is already paid', { orderId: order.id });
    }
    const windowClosed =
      !order.placedAt ||
      order.placedAt.getTime() + ORDER_PAYMENT_WINDOW_MINUTES * 60_000 < Date.now();
    if (order.status !== 'PENDING' || windowClosed) {
      throw conflict('ORDER_NOT_PAYABLE', 'This order can no longer be paid. Place it again.', {
        orderId: order.id,
      });
    }

    const amount = money(order.totalMinor, order.currency);
    let created;
    try {
      created = await this.gateway.createPayment({
        orderId: order.id,
        orderNumber: order.orderNumber,
        amount,
        email: order.email,
        taxReference: order.taxReference,
        idempotencyKey: `order-payment:${order.id}`,
      });
    } catch (err) {
      if (err instanceof GatewayError) {
        this.logger.error(`Payment creation for order ${order.id}: ${err.message}`);
        throw new BadGatewayException({
          statusCode: 502,
          code: 'PAYMENT_PROVIDER_ERROR',
          message: 'The payment provider could not be reached. Try again.',
        });
      }
      throw err;
    }
    if (
      created.amount.amountMinor !== amount.amountMinor ||
      created.amount.currency !== amount.currency
    ) {
      // Only reachable if the gateway ignored what we sent. Never hand out a
      // client secret for an amount that isn't the order's.
      this.logger.error(`Gateway returned a different amount for order ${order.id}`);
      throw new InternalServerErrorException('Payment amount mismatch');
    }

    let isNew = false;
    let payment;
    try {
      payment = await this.prisma.payment.create({
        data: {
          orderId: order.id,
          gateway: this.gateway.name,
          gatewayPaymentId: created.gatewayPaymentId,
          amountMinor: amount.amountMinor,
          currency: amount.currency,
        },
        select: paymentRowSelect,
      });
      isNew = true;
    } catch (err) {
      if (!(err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002')) throw err;
      // A retry, or a concurrent request: the gateway gave both the same intent.
      payment = await this.prisma.payment.findUniqueOrThrow({
        where: {
          gateway_gatewayPaymentId: {
            gateway: this.gateway.name,
            gatewayPaymentId: created.gatewayPaymentId,
          },
        },
        select: paymentRowSelect,
      });
    }
    if (isNew) {
      this.events.emit('payment.created', {
        paymentId: payment.id,
        orderId: order.id,
        gateway: payment.gateway,
        amountMinor: payment.amountMinor,
        currency: payment.currency,
      });
    }
    return {
      payment: {
        id: payment.id,
        orderId: order.id,
        gateway: payment.gateway,
        status: payment.status,
        amountMinor: payment.amountMinor,
        currency: payment.currency,
      },
      clientSecret: created.clientSecret,
    };
  }

  // -------------------------------------------------------------------------
  // Webhooks
  // -------------------------------------------------------------------------

  async handleWebhook(
    gatewayName: string,
    rawBody: Buffer | undefined,
    signature: string | undefined,
  ): Promise<WebhookResult> {
    if (gatewayName !== this.gateway.name) throw new NotFoundException('Unknown payment gateway');
    if (!rawBody || rawBody.length === 0) throw new BadRequestException('Empty webhook body');

    let event: GatewayEvent;
    try {
      event = this.gateway.parseWebhook(rawBody, signature);
    } catch (err) {
      if (err instanceof WebhookSignatureError) {
        this.logger.warn(`Rejected ${gatewayName} webhook: ${err.message}`);
        throw new BadRequestException('Invalid webhook signature');
      }
      if (err instanceof WebhookPayloadError) {
        this.logger.error(`Rejected ${gatewayName} webhook: ${err.message}`);
        throw new BadRequestException(err.message);
      }
      throw err;
    }
    return this.processEvent(event);
  }

  /** Applies a verified event exactly once. Public for tests of the concurrency guarantees. */
  async processEvent(event: GatewayEvent): Promise<WebhookResult> {
    const after: AfterCommit = { emit: [], reconcile: false, email: false };
    const gatewayPaymentId = 'gatewayPaymentId' in event ? event.gatewayPaymentId : null;

    const outcome = await this.prisma.$transaction(
      async (tx) => {
        // The exactly-once key. A concurrent duplicate blocks here until this
        // transaction ends: if it commits, the duplicate inserts nothing.
        const inserted = await tx.$queryRaw<Array<{ id: string }>>`
          INSERT INTO payment_webhook_events
            (id, gateway, event_id, type, gateway_payment_id, outcome, created_at, updated_at)
          VALUES (gen_random_uuid()::text, ${this.gateway.name}, ${event.eventId}, ${event.type},
                  ${gatewayPaymentId}, 'processing', now(), now())
          ON CONFLICT (gateway, event_id) DO NOTHING
          RETURNING id`;
        const row = inserted[0];
        if (!row) return 'replayed' as const;

        const result = await this.apply(tx, event, after);
        await tx.paymentWebhookEvent.update({
          where: { id: row.id },
          data: { outcome: result.outcome, orderId: result.orderId },
        });
        return result.outcome;
      },
      { timeout: 15_000 },
    );

    if (outcome === 'replayed') {
      this.logger.log(`Webhook ${event.eventId} already processed; ignored`);
      return { outcome };
    }
    for (const emit of after.emit) emit();
    if (after.reconcile) await this.enqueueReconcile();
    if (after.email) await this.email.enqueueSend();
    return { outcome };
  }

  private async apply(
    tx: Tx,
    event: GatewayEvent,
    after: AfterCommit,
  ): Promise<{ outcome: Outcome; orderId: string | null }> {
    switch (event.kind) {
      case 'payment_succeeded':
        return this.onSucceeded(tx, event, after);
      case 'payment_failed': {
        const payment = await this.findPayment(tx, event.gatewayPaymentId, event.orderId);
        if (!payment) return { outcome: 'unknown_payment', orderId: null };
        // The intent stays open: the shopper can try another card while the
        // order's stock is held. Nothing is released on a decline.
        after.emit.push(() =>
          this.events.emit('payment.failed', {
            paymentId: payment.id,
            orderId: payment.orderId,
            failureCode: event.failureCode,
          }),
        );
        return { outcome: 'failed_attempt', orderId: payment.orderId };
      }
      case 'payment_canceled':
        return this.onCanceled(tx, event, after);
      case 'refund_updated': {
        const refund = event.refundId
          ? await tx.refund.findUnique({ where: { id: event.refundId }, select: { id: true } })
          : await tx.refund.findFirst({
              where: { gatewayRefundId: event.gatewayRefundId },
              select: { id: true },
            });
        // Not one of ours: a refund made in the provider's dashboard (M7).
        if (!refund) return this.onDashboardRefund(tx, event, after);
        const orderId = await this.settleRefund(
          tx,
          refund.id,
          event.gatewayRefundId,
          event.status,
          after,
        );
        return { outcome: 'refund_updated', orderId };
      }
      case 'dispute_updated':
        return this.onDispute(tx, event, after);
      case 'ignored':
        return { outcome: 'ignored', orderId: null };
    }
  }

  /**
   * A refund made in the gateway's dashboard (M7): recorded as a DASHBOARD
   * refund so the order's refunded total, its payment status and its tax are
   * right. Later events for it match by the gateway's refund id.
   */
  private async onDashboardRefund(
    tx: Tx,
    event: Extract<GatewayEvent, { kind: 'refund_updated' }>,
    after: AfterCommit,
  ): Promise<{ outcome: Outcome; orderId: string | null }> {
    if (!event.gatewayPaymentId || !event.amount || event.amount.amountMinor <= 0) {
      return { outcome: 'unknown_refund', orderId: null };
    }
    const found = await this.findPayment(tx, event.gatewayPaymentId, null);
    if (!found) return { outcome: 'unknown_refund', orderId: null };
    const order = await this.lockOrder(tx, found.orderId);
    const payment = await this.lockPayment(tx, found.id);
    const paying = await this.isPayingPayment(tx, event.gatewayPaymentId);
    const refund = await tx.refund.create({
      data: {
        orderId: order.id,
        paymentId: payment.id,
        amountMinor: event.amount.amountMinor,
        currency: event.amount.currency,
        reason: 'dashboard',
        kind: 'DASHBOARD',
        gatewayRefundId: event.gatewayRefundId,
        // Money the order was taxed on came back: its tax record must shrink too.
        reversesTax: paying && order.tax_reference !== null,
      },
      select: { id: true },
    });
    this.logger.warn(
      `Refund ${event.gatewayRefundId} for order #${order.order_number} was made in the gateway dashboard; recorded`,
    );
    after.emit.push(() =>
      this.events.emit('refund.requested', {
        refundId: refund.id,
        orderId: order.id,
        paymentId: payment.id,
        amountMinor: event.amount!.amountMinor,
        currency: event.amount!.currency,
        reason: 'dashboard',
        kind: 'DASHBOARD',
      }),
    );
    await this.settleRefund(tx, refund.id, event.gatewayRefundId, event.status, after);
    return { outcome: 'dashboard_refund', orderId: order.id };
  }

  /**
   * A chargeback (M7): mirrored into payment_disputes so the order shows it,
   * and an alert goes to the operator (EmailService listens for
   * dispute.opened). Responding happens in the gateway's dashboard; a lost
   * dispute is not turned into a refund row — the gateway took the money,
   * the dispute row records it.
   */
  private async onDispute(
    tx: Tx,
    event: Extract<GatewayEvent, { kind: 'dispute_updated' }>,
    after: AfterCommit,
  ): Promise<{ outcome: Outcome; orderId: string | null }> {
    if (!event.gatewayPaymentId) return { outcome: 'unknown_payment', orderId: null };
    const payment = await this.findPayment(tx, event.gatewayPaymentId, null);
    if (!payment) return { outcome: 'unknown_payment', orderId: null };

    const existing = await tx.paymentDispute.findUnique({
      where: { gatewayDisputeId: event.gatewayDisputeId },
      select: { id: true, status: true, closedAt: true },
    });
    const closedAt = event.closed ? new Date() : null;
    if (!existing) {
      const dispute = await tx.paymentDispute.create({
        data: {
          paymentId: payment.id,
          orderId: payment.orderId,
          gatewayDisputeId: event.gatewayDisputeId,
          amountMinor: event.amount.amountMinor,
          currency: event.amount.currency,
          reason: event.reason,
          status: event.status,
          closedAt,
        },
        select: { id: true },
      });
      after.emit.push(() => {
        this.events.emit('dispute.opened', {
          disputeId: dispute.id,
          orderId: payment.orderId,
          paymentId: payment.id,
          amountMinor: event.amount.amountMinor,
          currency: event.amount.currency,
          reason: event.reason,
        });
        if (event.closed) {
          this.events.emit('dispute.closed', {
            disputeId: dispute.id,
            orderId: payment.orderId,
            status: event.status,
          });
        }
      });
      return { outcome: 'dispute_recorded', orderId: payment.orderId };
    }

    await tx.paymentDispute.update({
      where: { id: existing.id },
      data: {
        status: event.status,
        amountMinor: event.amount.amountMinor,
        reason: event.reason,
        ...(event.closed && !existing.closedAt ? { closedAt } : {}),
      },
    });
    const nowClosed = event.closed && !existing.closedAt;
    after.emit.push(() =>
      nowClosed
        ? this.events.emit('dispute.closed', {
            disputeId: existing.id,
            orderId: payment.orderId,
            status: event.status,
          })
        : this.events.emit('dispute.updated', {
            disputeId: existing.id,
            orderId: payment.orderId,
            status: event.status,
          }),
    );
    return { outcome: 'dispute_recorded', orderId: payment.orderId };
  }

  private async onSucceeded(
    tx: Tx,
    event: Extract<GatewayEvent, { kind: 'payment_succeeded' }>,
    after: AfterCommit,
  ): Promise<{ outcome: Outcome; orderId: string | null }> {
    const found = await this.findPayment(tx, event.gatewayPaymentId, event.orderId);
    if (!found) return { outcome: 'unknown_payment', orderId: null };

    // Lock order, then payment: the same order as cancellation below.
    const order = await this.lockOrder(tx, found.orderId);
    const payment = await this.lockPayment(tx, found.id);
    if (['CAPTURED', 'REFUNDED', 'PARTIALLY_REFUNDED'].includes(payment.status)) {
      return { outcome: 'already_processed', orderId: order.id };
    }

    await tx.payment.update({ where: { id: payment.id }, data: { status: 'CAPTURED' } });
    const received = event.amountReceived;

    const amountMatches =
      received.currency === payment.currency &&
      received.amountMinor === payment.amount_minor &&
      payment.amount_minor === order.total_minor &&
      payment.currency === order.currency;
    if (!amountMatches) {
      // The money doesn't match the order (an intent altered outside this
      // system). Never ship for it: give it back.
      this.logger.error(
        `Payment ${payment.id} for order ${order.id}: received ${received.amountMinor} ${received.currency}, expected ${order.total_minor} ${order.currency}`,
      );
      after.emit.push(() =>
        this.events.emit('payment.amount_mismatch', {
          paymentId: payment.id,
          orderId: order.id,
          expectedMinor: order.total_minor,
          receivedMinor: received.amountMinor,
          currency: received.currency,
        }),
      );
      await this.requestRefund(
        tx,
        payment,
        order.id,
        received.amountMinor,
        received.currency,
        'amount_mismatch',
        after,
      );
      return { outcome: 'amount_mismatch', orderId: order.id };
    }

    if (order.status === 'PENDING') {
      await this.commitPaidOrder(tx, order, payment, false, after);
      return { outcome: 'paid', orderId: order.id };
    }

    if (order.status === 'CANCELLED') {
      const reheld = await this.rereserve(tx, order.id);
      if (reheld) {
        after.emit.push(() =>
          this.events.emit('inventory.reserved', {
            checkoutId: reheld.checkoutId,
            variantIds: reheld.variantIds,
            units: reheld.units,
          }),
        );
        await this.commitPaidOrder(tx, order, payment, true, after);
        return { outcome: 'late_paid', orderId: order.id };
      }
      await this.requestRefund(
        tx,
        payment,
        order.id,
        received.amountMinor,
        received.currency,
        'late_payment_out_of_stock',
        after,
      );
      return { outcome: 'late_refund', orderId: order.id };
    }

    // Already paid (or further along) by another payment: this one is extra.
    await this.requestRefund(
      tx,
      payment,
      order.id,
      received.amountMinor,
      received.currency,
      'duplicate_payment',
      after,
    );
    return { outcome: 'duplicate_refund', orderId: order.id };
  }

  private async onCanceled(
    tx: Tx,
    event: Extract<GatewayEvent, { kind: 'payment_canceled' }>,
    after: AfterCommit,
  ): Promise<{ outcome: Outcome; orderId: string | null }> {
    const found = await this.findPayment(tx, event.gatewayPaymentId, event.orderId);
    if (!found) return { outcome: 'unknown_payment', orderId: null };
    const order = await this.lockOrder(tx, found.orderId);
    const payment = await this.lockPayment(tx, found.id);

    if (payment.status === 'PENDING') {
      await tx.payment.update({ where: { id: payment.id }, data: { status: 'VOIDED' } });
      after.emit.push(() =>
        this.events.emit('payment.voided', { paymentId: payment.id, orderId: order.id }),
      );
    }
    if (order.status === 'PENDING') {
      // The intent can't be paid any more, so the order can't be either.
      const released = await releaseForOrders(tx, [order.id], 'payment_canceled');
      await tx.order.update({
        where: { id: order.id },
        data: { status: 'CANCELLED', cancelledAt: new Date() },
      });
      after.emit.push(() => {
        this.events.emit('order.cancelled', {
          orderId: order.id,
          orderNumber: order.order_number,
          reason: 'payment_canceled',
        });
        if (released.units > 0) {
          this.events.emit('inventory.released', {
            variantIds: released.variantIds,
            units: released.units,
            reason: 'payment_canceled',
            checkoutIds: released.checkoutIds,
          });
        }
      });
    }
    return { outcome: 'cancelled', orderId: order.id };
  }

  /**
   * PENDING (or re-held) order → PAID: reservations COMMITTED, `reserved` and
   * `on_hand` down by the same units via a SALE ledger row per level. One
   * transaction — the caller's.
   */
  private async commitPaidOrder(
    tx: Tx,
    order: LockedOrder,
    payment: LockedPayment,
    late: boolean,
    after: AfterCommit,
  ): Promise<void> {
    const committed = await commitForOrder(tx, order.id);
    const sale = await recordSale(tx, {
      committed,
      orderId: order.id,
      orderNumber: order.order_number,
      actor: this.actor,
    });
    await tx.order.update({
      where: { id: order.id },
      data: { status: 'PAID', paidAt: new Date() },
    });
    // M7: shipments per warehouse, the confirmation and the supplier work
    // orders — in this transaction, so they exist exactly when PAID does.
    const paid = await onOrderPaid(tx, { orderId: order.id, committed });
    if (paid.emailIds.length) after.email = true;
    for (const supplierId of paid.unnotifiedSuppliers) {
      this.logger.warn(
        `Order #${order.order_number}: supplier ${supplierId} has no contact email — forward the order by hand`,
      );
    }
    for (const short of sale.shortfalls) {
      this.logger.warn(
        `Order #${order.order_number}: ${short.units} unit(s) of ${short.sku} at ${short.locationCode} sold beyond recorded stock — confirm with the supplier`,
      );
    }
    if (order.tax_reference && this.tax.recordTransaction) after.reconcile = true;

    after.emit.push(() => {
      this.events.emit('payment.succeeded', {
        paymentId: payment.id,
        orderId: order.id,
        amountMinor: payment.amount_minor,
        currency: payment.currency,
        late,
      });
      this.events.emit('order.paid', {
        orderId: order.id,
        orderNumber: order.order_number,
        paymentId: payment.id,
        totalMinor: order.total_minor,
        currency: order.currency,
        late,
      });
      for (const shipment of paid.shipments) {
        this.events.emit('shipment.created', {
          shipmentId: shipment.shipmentId,
          orderId: order.id,
          supplierId: shipment.supplierId,
          locationId: shipment.locationId,
          units: shipment.units,
          source: 'payment',
        });
      }
      for (const emailId of paid.emailIds) {
        this.events.emit('email.queued', { emailId, kind: 'order', orderId: order.id });
      }
      for (const entry of sale.entries) {
        this.events.emit('inventory.changed', {
          variantId: entry.variantId,
          sku: entry.sku,
          locationCode: entry.locationCode,
          beforeOnHand: entry.beforeOnHand,
          afterOnHand: entry.afterOnHand,
          reason: 'sale',
          ledgerEntryId: entry.entryId,
          orderId: order.id,
        });
      }
    });
  }

  /**
   * Late payment: holds the cancelled order's lines again, from whatever is
   * available now, and hands the hold to the order. Null when any line can't
   * be held (sold out meanwhile, or the variant is gone) — nothing is written
   * in that case, and the caller refunds.
   */
  private async rereserve(
    tx: Tx,
    orderId: string,
  ): Promise<{ checkoutId: string; variantIds: string[]; units: number } | null> {
    const [checkout, lines] = await Promise.all([
      tx.checkout.findUnique({ where: { orderId }, select: { id: true } }),
      tx.orderLine.findMany({ where: { orderId }, select: { variantId: true, quantity: true } }),
    ]);
    if (!checkout || lines.length === 0) return null;
    const wanted: Array<{ variantId: string; quantity: number }> = [];
    for (const line of lines) {
      if (!line.variantId) return null;
      wanted.push({ variantId: line.variantId, quantity: line.quantity });
    }
    const items = await tx.inventoryItem.findMany({
      where: { variantId: { in: wanted.map((l) => l.variantId) } },
      select: { variantId: true, tracked: true },
    });
    const tracked = new Set(items.filter((i) => i.tracked).map((i) => i.variantId));
    const expiresAt = new Date(Date.now() + ORDER_PAYMENT_WINDOW_MINUTES * 60_000);
    try {
      // Throws before writing anything when stock is short.
      const reserve = await reserveForCheckout(tx, {
        checkoutId: checkout.id,
        lines: wanted,
        trackedVariantIds: tracked,
        expiresAt,
      });
      await attachToOrder(tx, { checkoutId: checkout.id, orderId, expiresAt });
      return {
        checkoutId: checkout.id,
        variantIds: reserve.reservedVariantIds,
        units: reserve.reservedUnits,
      };
    } catch (err) {
      if (err instanceof InsufficientStockError) return null;
      throw err;
    }
  }

  private async requestRefund(
    tx: Tx,
    payment: LockedPayment,
    orderId: string,
    amountMinor: number,
    currency: string,
    reason: RefundReason,
    after: AfterCommit,
  ): Promise<void> {
    const refund = await tx.refund.create({
      data: { orderId, paymentId: payment.id, amountMinor, currency, reason },
      select: { id: true },
    });
    after.reconcile = true;
    after.emit.push(() =>
      this.events.emit('refund.requested', {
        refundId: refund.id,
        orderId,
        paymentId: payment.id,
        amountMinor,
        currency,
        reason,
        kind: 'SYSTEM',
      }),
    );
  }

  /**
   * Whether this gateway payment is the one that paid its order (its
   * succeeded webhook turned the order PAID), as opposed to a duplicate or a
   * refunded mismatch. Only refunds of the paying payment refund the order.
   */
  private async isPayingPayment(tx: Tx, gatewayPaymentId: string): Promise<boolean> {
    const row = await tx.paymentWebhookEvent.findFirst({
      where: {
        gateway: this.gateway.name,
        gatewayPaymentId,
        outcome: { in: ['paid', 'late_paid'] },
      },
      select: { id: true },
    });
    return row !== null;
  }

  /**
   * Records what the gateway says about one of our refunds. A final status
   * is never overwritten; the gateway id is filled in whenever it is known.
   * Returns the refund's order id.
   */
  private async settleRefund(
    tx: Tx,
    refundId: string,
    gatewayRefundId: string,
    status: GatewayRefundStatus,
    after: AfterCommit,
  ): Promise<string> {
    // Lock order first (hardening pass 3): staff refunds and cancellations
    // lock order → payment, and settling a refund updates the payment and then
    // the order. Taking the order here first means the two serialize instead
    // of deadlocking. A refund's order never changes, so reading it unlocked
    // is safe.
    const owner = await tx.refund.findUniqueOrThrow({
      where: { id: refundId },
      select: { orderId: true },
    });
    await this.lockOrder(tx, owner.orderId);
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        order_id: string;
        payment_id: string;
        status: string;
        amount_minor: number;
        currency: string;
        gateway_refund_id: string | null;
      }>
    >`SELECT id, order_id, payment_id, status, amount_minor, currency, gateway_refund_id
      FROM refunds WHERE id = ${refundId} FOR UPDATE`;
    const refund = rows[0]!;
    if (refund.status !== 'PENDING' || status === 'pending') {
      if (!refund.gateway_refund_id) {
        await tx.refund.update({ where: { id: refund.id }, data: { gatewayRefundId } });
      }
      return refund.order_id;
    }
    const final = status === 'succeeded' ? 'SUCCEEDED' : 'FAILED';
    await tx.refund.update({
      where: { id: refund.id },
      data: { status: final, gatewayRefundId },
    });
    if (final === 'SUCCEEDED') {
      await this.applySucceededRefund(tx, refund, after);
    }
    const payload = {
      refundId: refund.id,
      orderId: refund.order_id,
      amountMinor: refund.amount_minor,
      currency: refund.currency,
    };
    after.emit.push(() =>
      final === 'SUCCEEDED'
        ? this.events.emit('refund.succeeded', payload)
        : this.events.emit('refund.failed', payload),
    );
    if (final === 'FAILED') {
      this.logger.error(
        `Refund ${refund.id} for order ${refund.order_id} failed — needs attention`,
      );
    }
    return refund.order_id;
  }

  /**
   * A refund's money is back with the customer (M7: partial refunds): the
   * payment is REFUNDED once its succeeded refunds cover what was captured,
   * PARTIALLY_REFUNDED before that; an order whose paying payment is fully
   * refunded becomes REFUNDED (a cancelled order stays CANCELLED). The
   * customer is told by email.
   */
  private async applySucceededRefund(
    tx: Tx,
    refund: {
      id: string;
      order_id: string;
      payment_id: string;
      amount_minor: number;
      currency: string;
    },
    after: AfterCommit,
  ): Promise<void> {
    const payment = await tx.payment.findUniqueOrThrow({
      where: { id: refund.payment_id },
      select: { id: true, amountMinor: true, gatewayPaymentId: true },
    });
    const [refunded, system] = await Promise.all([
      tx.refund.aggregate({
        where: { paymentId: payment.id, status: 'SUCCEEDED' },
        _sum: { amountMinor: true },
      }),
      tx.refund.count({ where: { id: refund.id, kind: 'SYSTEM' } }),
    ]);
    // A system refund (amount mismatch, late payment) always gives back
    // everything that was captured, which can differ from the amount asked.
    const full = system > 0 || (refunded._sum.amountMinor ?? 0) >= payment.amountMinor;
    await tx.payment.update({
      where: { id: payment.id },
      data: { status: full ? 'REFUNDED' : 'PARTIALLY_REFUNDED' },
    });

    const order = await this.lockOrder(tx, refund.order_id);
    if (
      full &&
      REFUNDABLE_ORDER_STATUSES.includes(order.status) &&
      payment.gatewayPaymentId &&
      (await this.isPayingPayment(tx, payment.gatewayPaymentId))
    ) {
      await tx.order.update({ where: { id: order.id }, data: { status: 'REFUNDED' } });
      after.emit.push(() =>
        this.events.emit('order.status_changed', {
          orderId: order.id,
          orderNumber: order.order_number,
          from: order.status,
          to: 'REFUNDED',
        }),
      );
    }

    const contact = await tx.order.findUniqueOrThrow({
      where: { id: order.id },
      select: { email: true },
    });
    const emailId = await queueEmail(tx, {
      kind: 'refund_issued',
      dedupeKey: `refund_issued:${refund.id}`,
      to: contact.email,
      orderId: order.id,
      rendered: refundIssuedEmail({
        orderNumber: order.order_number,
        amountMinor: refund.amount_minor,
        currency: refund.currency,
        statusUrl: orderStatusUrl(order.id),
      }),
    });
    if (emailId) {
      after.email = true;
      after.emit.push(() =>
        this.events.emit('email.queued', { emailId, kind: 'refund_issued', orderId: order.id }),
      );
    }
  }

  // -------------------------------------------------------------------------
  // Reconcile (worker job, every minute and after webhooks that need it)
  // -------------------------------------------------------------------------

  /**
   * The gateway calls nothing else may make inside a transaction or request:
   *   1. send PENDING refunds (idempotency key = our refund id);
   *   2. cancel the open payment of an order the sweep cancelled, so a
   *      shopper can't pay for stock that was released;
   *   3. commit paid orders' tax calculations with the tax provider;
   *   4. reverse the taxed part of succeeded refunds (M7), once the order's
   *      tax transaction exists.
   * A failure is logged and retried on the next pass.
   */
  async reconcile() {
    const result = {
      refundsSent: 0,
      paymentsVoided: 0,
      taxRecorded: 0,
      taxReversed: 0,
      errors: 0,
    };

    const dueRefunds = await this.prisma.refund.findMany({
      where: { status: 'PENDING', gatewayRefundId: null },
      orderBy: { createdAt: 'asc' },
      take: RECONCILE_BATCH,
      select: {
        id: true,
        amountMinor: true,
        currency: true,
        payment: { select: { gateway: true, gatewayPaymentId: true } },
      },
    });
    for (const refund of dueRefunds) {
      if (refund.payment.gateway !== this.gateway.name || !refund.payment.gatewayPaymentId)
        continue;
      try {
        const sent = await this.gateway.refund({
          refundId: refund.id,
          gatewayPaymentId: refund.payment.gatewayPaymentId,
          amount: money(refund.amountMinor, refund.currency),
          idempotencyKey: `refund:${refund.id}`,
        });
        const after: AfterCommit = { emit: [], reconcile: false, email: false };
        await this.prisma.$transaction((tx) =>
          this.settleRefund(tx, refund.id, sent.gatewayRefundId, sent.status, after),
        );
        for (const emit of after.emit) emit();
        if (after.email) await this.email.enqueueSend();
        result.refundsSent += 1;
      } catch (err) {
        result.errors += 1;
        this.logger.error(`Refund ${refund.id} not sent: ${errorMessage(err)}`);
      }
    }

    const stale = await this.prisma.payment.findMany({
      where: { status: 'PENDING', gateway: this.gateway.name, order: { status: 'CANCELLED' } },
      orderBy: { createdAt: 'asc' },
      take: RECONCILE_BATCH,
      select: { id: true, orderId: true, gatewayPaymentId: true },
    });
    for (const payment of stale) {
      if (!payment.gatewayPaymentId) continue;
      try {
        const answer = await this.gateway.cancelPayment(
          payment.gatewayPaymentId,
          `cancel-payment:${payment.id}`,
        );
        if (answer !== 'cancelled') continue;
        const voided = await this.prisma.payment.updateMany({
          where: { id: payment.id, status: 'PENDING' },
          data: { status: 'VOIDED' },
        });
        if (voided.count > 0) {
          this.events.emit('payment.voided', { paymentId: payment.id, orderId: payment.orderId });
          result.paymentsVoided += 1;
        }
      } catch (err) {
        result.errors += 1;
        this.logger.error(`Payment ${payment.id} not cancelled: ${errorMessage(err)}`);
      }
    }

    if (this.tax.recordTransaction) {
      const unrecorded = await this.prisma.order.findMany({
        where: {
          paidAt: { not: null },
          taxReference: { not: null },
          taxTransactionReference: null,
        },
        orderBy: { paidAt: 'asc' },
        take: RECONCILE_BATCH,
        select: { id: true, orderNumber: true, taxProvider: true, taxReference: true },
      });
      for (const order of unrecorded) {
        try {
          const reference = await this.tax.recordTransaction({
            reference: order.taxReference!,
            orderId: order.id,
            orderNumber: order.orderNumber,
          });
          const saved = await this.prisma.order.updateMany({
            where: { id: order.id, taxTransactionReference: null },
            data: { taxTransactionReference: reference },
          });
          if (saved.count > 0) {
            this.events.emit('tax.recorded', {
              orderId: order.id,
              provider: order.taxProvider ?? 'unknown',
              reference,
            });
            result.taxRecorded += 1;
          }
        } catch (err) {
          result.errors += 1;
          this.logger.error(`Tax for order ${order.id} not recorded: ${errorMessage(err)}`);
        }
      }
    }

    if (this.tax.reverseTransaction) {
      const due = await this.prisma.refund.findMany({
        where: {
          status: 'SUCCEEDED',
          reversesTax: true,
          taxReversalReference: null,
          order: { taxTransactionReference: { not: null } },
        },
        orderBy: { createdAt: 'asc' },
        take: RECONCILE_BATCH,
        select: {
          id: true,
          amountMinor: true,
          currency: true,
          order: {
            select: {
              id: true,
              orderNumber: true,
              totalMinor: true,
              taxProvider: true,
              taxTransactionReference: true,
              _count: { select: { refunds: { where: { taxReversalReference: { not: null } } } } },
            },
          },
        },
      });
      for (const refund of due) {
        const order = refund.order;
        try {
          // `full` only for one refund of the whole order with nothing reversed
          // before it; anything else reverses exactly the refunded amount.
          const mode =
            refund.amountMinor === order.totalMinor && order._count.refunds === 0
              ? 'full'
              : 'partial';
          const reference = await this.tax.reverseTransaction({
            transactionReference: order.taxTransactionReference!,
            refundId: refund.id,
            orderNumber: order.orderNumber,
            amount: money(refund.amountMinor, refund.currency),
            mode,
          });
          const saved = await this.prisma.refund.updateMany({
            where: { id: refund.id, taxReversalReference: null },
            data: { taxReversalReference: reference },
          });
          if (saved.count > 0) {
            this.events.emit('tax.reversed', {
              orderId: order.id,
              refundId: refund.id,
              provider: order.taxProvider ?? 'unknown',
              reference,
            });
            result.taxReversed += 1;
          }
        } catch (err) {
          result.errors += 1;
          this.logger.error(`Tax reversal for refund ${refund.id} failed: ${errorMessage(err)}`);
        }
      }
    }

    if (
      result.refundsSent ||
      result.paymentsVoided ||
      result.taxRecorded ||
      result.taxReversed ||
      result.errors
    ) {
      this.logger.log(
        `Reconciled: ${result.refundsSent} refunds sent, ${result.paymentsVoided} payments voided, ${result.taxRecorded} tax records, ${result.taxReversed} tax reversals, ${result.errors} errors`,
      );
    }
    return result;
  }

  // -------------------------------------------------------------------------
  // Admin (payment:read)
  // -------------------------------------------------------------------------

  async list(actor: Actor, query: ListPaymentsQuery) {
    this.authz.require(actor, 'payment:read');
    const where: Prisma.PaymentWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.orderId ? { orderId: query.orderId } : {}),
    };
    const [total, payments] = await this.prisma.$transaction([
      this.prisma.payment.count({ where }),
      this.prisma.payment.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: (query.page - 1) * query.perPage,
        take: query.perPage,
        select: {
          ...paymentRowSelect,
          order: { select: { orderNumber: true, status: true, email: true } },
          refunds: {
            orderBy: { createdAt: 'asc' },
            select: { id: true, status: true, amountMinor: true, currency: true, reason: true },
          },
        },
      }),
    ]);
    return { items: payments, total, page: query.page, perPage: query.perPage };
  }

  async get(actor: Actor, id: string) {
    this.authz.require(actor, 'payment:read');
    const payment = await this.prisma.payment.findUnique({
      where: { id },
      select: {
        ...paymentRowSelect,
        order: {
          select: {
            orderNumber: true,
            status: true,
            email: true,
            totalMinor: true,
            currency: true,
            taxProvider: true,
            taxReference: true,
            taxTransactionReference: true,
            placedAt: true,
            paidAt: true,
          },
        },
        refunds: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            status: true,
            amountMinor: true,
            currency: true,
            reason: true,
            gatewayRefundId: true,
            createdAt: true,
          },
        },
      },
    });
    if (!payment) throw new NotFoundException('Payment not found');
    const webhookEvents = await this.prisma.paymentWebhookEvent.findMany({
      where: { gateway: payment.gateway, gatewayPaymentId: payment.gatewayPaymentId },
      orderBy: { createdAt: 'asc' },
      select: { eventId: true, type: true, outcome: true, createdAt: true },
    });
    return { ...payment, webhookEvents };
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  /** Our payment row for a gateway payment id, if the order id (when the event carries one) agrees. */
  private async findPayment(tx: Tx, gatewayPaymentId: string, orderId: string | null) {
    const payment = await tx.payment.findUnique({
      where: { gateway_gatewayPaymentId: { gateway: this.gateway.name, gatewayPaymentId } },
      select: { id: true, orderId: true },
    });
    if (!payment || (orderId !== null && orderId !== payment.orderId)) {
      // Not created by this system (a dashboard charge, another app on the
      // same account). Recorded and acknowledged, never acted on.
      this.logger.error(`Webhook for unknown payment ${gatewayPaymentId}; nothing done`);
      return null;
    }
    return payment;
  }

  private async lockOrder(tx: Tx, orderId: string): Promise<LockedOrder> {
    const rows = await tx.$queryRaw<LockedOrder[]>`
      SELECT id, order_number, status::text AS status, total_minor, currency, tax_reference
      FROM orders WHERE id = ${orderId} FOR UPDATE`;
    return rows[0]!;
  }

  private async lockPayment(tx: Tx, paymentId: string): Promise<LockedPayment> {
    const rows = await tx.$queryRaw<LockedPayment[]>`
      SELECT id, order_id, status::text AS status, amount_minor, currency
      FROM payments WHERE id = ${paymentId} FOR UPDATE`;
    return rows[0]!;
  }

  async enqueueReconcile(): Promise<void> {
    try {
      await this.queue.enqueue(QUEUE_NAMES.payments, JOB_NAMES.reconcilePayments, {});
    } catch (err) {
      // The every-minute schedule catches up; the webhook already committed.
      this.logger.warn(`Could not queue payments reconcile: ${errorMessage(err)}`);
    }
  }
}

const paymentRowSelect = {
  id: true,
  orderId: true,
  gateway: true,
  gatewayPaymentId: true,
  status: true,
  amountMinor: true,
  currency: true,
  createdAt: true,
  updatedAt: true,
} satisfies Prisma.PaymentSelect;

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
