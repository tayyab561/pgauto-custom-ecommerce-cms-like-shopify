import { ConflictException, Injectable, UnprocessableEntityException } from '@nestjs/common';
import { Prisma } from '@pgautohub/db';
import {
  type Actor,
  type CancelOrderInput,
  type CreateRefundInput,
  type StaffRefundReason,
} from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { DomainEventsService } from '../common/domain-events.service';
import { AuditService } from '../audit/audit.service';
import { PaymentsService } from '../payments/payments.service';
import { EmailService } from '../email/email.service';
import { queueEmail } from '../email/email-outbox';
import { supplierOrderCancelledEmail } from '../email/email-templates';
import { type RestockLine, type SaleEntry, recordRestock } from '../inventory/inventory-ledger';
import {
  type LockedOrderRow,
  type PayingPaymentRow,
  lockOrder,
  lockPayingPayment,
} from './order-locks';
import { refundableOf } from './orders.service';

type Tx = Prisma.TransactionClient;

const conflict = (code: string, message: string, extra: object = {}) =>
  new ConflictException({ statusCode: 409, code, message, ...extra });

const refundSelect = {
  id: true,
  orderId: true,
  paymentId: true,
  kind: true,
  status: true,
  amountMinor: true,
  currency: true,
  reason: true,
  note: true,
  requestedById: true,
  createdAt: true,
} satisfies Prisma.RefundSelect;

interface StaffRefundRow {
  id: string;
  paymentId: string;
  amountMinor: number;
  currency: string;
  reason: string;
}

/**
 * Staff refunds and cancellations (M7). Permission: order:refund (OWNER,
 * ADMIN).
 *
 * The request never names an amount the server trusts blindly: it is checked
 * against what is still refundable on the payment that paid the order —
 * captured minus every refund pending or done — under that payment's row
 * lock, so two staff refunding at once can't give back more than was paid.
 * The refund row is written PENDING with its audit entry in one transaction;
 * the gateway call happens in the payments reconcile job (idempotency key
 * `refund:<id>`), never in the request. Stripe Tax is reversed once the
 * refund has succeeded (reconcile step 4).
 *
 * `Idempotency-Key` is required: the same key (scoped to the order) returns
 * the first result; reused with a different body it is a 409.
 */
@Injectable()
export class RefundsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
    private readonly events: DomainEventsService,
    private readonly audit: AuditService,
    private readonly payments: PaymentsService,
    private readonly email: EmailService,
  ) {}

  async refund(actor: Actor, orderId: string, idempotencyKey: string, input: CreateRefundInput) {
    this.authz.require(actor, 'order:refund');
    if (actor.type !== 'ADMIN')
      throw new UnprocessableEntityException('Staff refunds need an admin');
    const scopedKey = `${orderId}:${idempotencyKey}`;
    const replay = await this.findReplay(scopedKey, input);
    if (replay) return { refund: replay, replayed: true };

    let created: { refund: StaffRefundRow; order: LockedOrderRow };
    try {
      created = await this.prisma.$transaction(async (tx) => {
        const order = await lockOrder(tx, orderId);
        const payment = await lockPayingPayment(tx, orderId);
        if (!payment) throw conflict('ORDER_NOT_PAID', 'This order has no payment to refund');
        const refund = await this.createStaffRefund(tx, {
          actor,
          order,
          payment,
          amountMinor: input.amountMinor,
          reason: input.reason,
          note: input.note ?? null,
          idempotencyKey: scopedKey,
        });
        await this.audit.record(
          {
            actor,
            action: 'order.refund_requested',
            subjectType: 'order',
            subjectId: orderId,
            after: {
              refundId: refund.id,
              amountMinor: refund.amountMinor,
              reason: input.reason,
              note: input.note ?? null,
            },
          },
          tx,
        );
        return { refund, order };
      });
    } catch (err) {
      // A concurrent request with this key committed first: same answer.
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        const raced = await this.findReplay(scopedKey, input);
        if (raced) return { refund: raced, replayed: true };
      }
      throw err;
    }

    this.emitRequested(orderId, created.refund);
    await this.payments.enqueueReconcile();
    return { refund: await this.view(created.refund.id), replayed: false };
  }

  /**
   * Cancels a paid order before anything has shipped: its pending shipments
   * are cancelled, the units they held go back on the shelf (RESTOCK ledger
   * rows, never more than the order's SALE took at that warehouse), the order
   * becomes CANCELLED and everything still refundable is refunded. One
   * transaction. An order with any shipped unit is refused: refund it
   * instead (returns are handled with the supplier).
   */
  async cancel(actor: Actor, orderId: string, idempotencyKey: string, input: CancelOrderInput) {
    this.authz.require(actor, 'order:refund');
    if (actor.type !== 'ADMIN')
      throw new UnprocessableEntityException('Staff cancellations need an admin');
    const scopedKey = `${orderId}:${idempotencyKey}`;

    const outcome = await this.prisma.$transaction(
      async (tx) => {
        const order = await lockOrder(tx, orderId);
        if (order.status === 'CANCELLED') {
          const previous = await tx.refund.findUnique({
            where: { idempotencyKey: scopedKey },
            select: { id: true },
          });
          const audited = await tx.auditLog.findFirst({
            where: { action: 'order.cancelled', subjectType: 'order', subjectId: orderId },
            select: { id: true },
          });
          if (previous || audited) return { replayed: true as const };
          throw conflict('ORDER_NOT_CANCELLABLE', 'This order is already cancelled');
        }
        if (order.status !== 'PAID') {
          throw conflict(
            order.status === 'PENDING' ? 'ORDER_NOT_PAID' : 'ORDER_ALREADY_SHIPPED',
            order.status === 'PENDING'
              ? 'An unpaid order is cancelled by the payment window'
              : `A ${order.status} order can't be cancelled: refund it instead`,
          );
        }
        const payment = await lockPayingPayment(tx, orderId);
        if (!payment) throw conflict('ORDER_NOT_PAID', 'This order has no payment to refund');

        const shipments = await tx.shipment.findMany({
          where: { orderId, status: 'PENDING' },
          select: {
            id: true,
            locationId: true,
            location: { select: { code: true } },
            supplier: { select: { name: true } },
            lines: {
              select: {
                quantity: true,
                orderLine: {
                  select: {
                    variantId: true,
                    sku: true,
                    title: true,
                    variant: { select: { inventoryItem: { select: { id: true } } } },
                  },
                },
              },
            },
          },
        });
        if (shipments.length) {
          await tx.shipment.updateMany({
            where: { id: { in: shipments.map((s) => s.id) } },
            data: { status: 'CANCELLED', cancelledAt: new Date() },
          });
        }
        const restocked = await this.restock(tx, order, shipments, actor);
        const supplierEmails = await this.withdrawWorkOrders(tx, order, shipments);
        await tx.order.update({
          where: { id: orderId },
          data: { status: 'CANCELLED', cancelledAt: new Date() },
        });

        const refundable = await this.refundableFor(tx, payment);
        const refund =
          refundable > 0
            ? await this.createStaffRefund(tx, {
                actor,
                order,
                payment,
                amountMinor: refundable,
                reason: input.reason,
                note: input.note ?? null,
                idempotencyKey: scopedKey,
              })
            : null;
        await this.audit.record(
          {
            actor,
            action: 'order.cancelled',
            subjectType: 'order',
            subjectId: orderId,
            before: { status: 'PAID' },
            after: {
              status: 'CANCELLED',
              reason: input.reason,
              note: input.note ?? null,
              refundId: refund?.id ?? null,
              refundMinor: refund?.amountMinor ?? 0,
              cancelledShipments: shipments.map((s) => s.id),
              restockedUnits: restocked.reduce((n, e) => n + (e.afterOnHand - e.beforeOnHand), 0),
            },
          },
          tx,
        );
        return {
          replayed: false as const,
          order,
          refund,
          shipmentIds: shipments.map((s) => s.id),
          restocked,
          supplierEmails,
        };
      },
      { timeout: 15_000 },
    );

    if (!outcome.replayed) {
      const { order } = outcome;
      for (const shipmentId of outcome.shipmentIds) {
        this.events.emit('shipment.cancelled', { shipmentId, orderId });
      }
      for (const entry of outcome.restocked) {
        this.events.emit('inventory.changed', {
          variantId: entry.variantId,
          sku: entry.sku,
          locationCode: entry.locationCode,
          beforeOnHand: entry.beforeOnHand,
          afterOnHand: entry.afterOnHand,
          reason: 'restock',
          ledgerEntryId: entry.entryId,
          orderId,
        });
      }
      this.events.emit('order.cancelled', {
        orderId,
        orderNumber: order.order_number,
        reason: 'staff',
      });
      this.events.emit('order.status_changed', {
        orderId,
        orderNumber: order.order_number,
        from: 'PAID',
        to: 'CANCELLED',
      });
      if (outcome.refund) {
        this.emitRequested(orderId, outcome.refund);
        await this.payments.enqueueReconcile();
      }
      for (const emailId of outcome.supplierEmails) {
        this.events.emit('email.queued', { emailId, kind: 'supplier_order_cancelled', orderId });
      }
      if (outcome.supplierEmails.length) await this.email.enqueueSend();
    }
    const refunds = await this.prisma.refund.findMany({
      where: { orderId },
      orderBy: { createdAt: 'asc' },
      select: refundSelect,
    });
    const order = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { id: true, status: true, cancelledAt: true },
    });
    return { order, refunds, replayed: outcome.replayed };
  }

  // -------------------------------------------------------------------------

  private async createStaffRefund(
    tx: Tx,
    input: {
      actor: Actor;
      order: LockedOrderRow;
      payment: PayingPaymentRow;
      amountMinor: number;
      reason: StaffRefundReason;
      note: string | null;
      idempotencyKey: string;
    },
  ): Promise<StaffRefundRow> {
    const refundable = await this.refundableFor(tx, input.payment);
    if (input.amountMinor > refundable) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        code: 'REFUND_EXCEEDS_REFUNDABLE',
        message: `At most ${refundable} (minor units) can still be refunded`,
        refundableMinor: refundable,
      });
    }
    if (input.actor.type !== 'ADMIN') throw new Error('Staff refunds need an admin actor');
    return tx.refund.create({
      data: {
        orderId: input.order.id,
        paymentId: input.payment.id,
        kind: 'STAFF',
        amountMinor: input.amountMinor,
        currency: input.payment.currency,
        reason: input.reason,
        note: input.note,
        requestedById: input.actor.id,
        idempotencyKey: input.idempotencyKey,
        // The order was taxed (it has a tax calculation): reverse the share
        // this refund gives back once the money has moved.
        reversesTax: input.order.tax_reference !== null,
      },
      select: { id: true, paymentId: true, amountMinor: true, currency: true, reason: true },
    }) as Promise<StaffRefundRow>;
  }

  private async refundableFor(tx: Tx, payment: PayingPaymentRow): Promise<number> {
    const refunds = await tx.refund.findMany({
      where: { paymentId: payment.id },
      select: { amountMinor: true, currency: true, status: true },
    });
    return refundableOf({ amountMinor: payment.amount_minor, currency: payment.currency }, refunds)
      .amountMinor;
  }

  /**
   * Units of the cancelled shipments, given back at their warehouses — capped
   * at what the order's SALE rows took there minus anything already
   * restocked, so a sale that came up short (stock synced away under a hold)
   * never restocks units that were never taken.
   */
  private async restock(
    tx: Tx,
    order: LockedOrderRow,
    shipments: Array<{
      locationId: string | null;
      location: { code: string } | null;
      lines: Array<{
        quantity: number;
        orderLine: {
          variantId: string | null;
          sku: string;
          variant: { inventoryItem: { id: string } | null } | null;
        };
      }>;
    }>,
    actor: Actor,
  ): Promise<SaleEntry[]> {
    const wanted = new Map<string, RestockLine>();
    for (const shipment of shipments) {
      if (!shipment.locationId || !shipment.location) continue;
      for (const line of shipment.lines) {
        const itemId = line.orderLine.variant?.inventoryItem?.id;
        if (!itemId || !line.orderLine.variantId) continue;
        const key = `${itemId}:${shipment.locationId}`;
        const existing = wanted.get(key);
        if (existing) existing.units += line.quantity;
        else {
          wanted.set(key, {
            inventoryItemId: itemId,
            variantId: line.orderLine.variantId,
            sku: line.orderLine.sku,
            locationId: shipment.locationId,
            locationCode: shipment.location.code,
            units: line.quantity,
          });
        }
      }
    }
    if (wanted.size === 0) return [];
    const taken = await tx.inventoryLedgerEntry.groupBy({
      by: ['inventoryItemId', 'locationId'],
      where: { orderId: order.id, reason: { in: ['SALE', 'RESTOCK'] } },
      _sum: { delta: true },
    });
    const lines = [...wanted.values()].map((line) => {
      const net = taken.find(
        (t) => t.inventoryItemId === line.inventoryItemId && t.locationId === line.locationId,
      );
      // SALE deltas are negative, RESTOCK positive: −net is what is still out.
      const stillOut = Math.max(0, -(net?._sum.delta ?? 0));
      return { ...line, units: Math.min(line.units, stillOut) };
    });
    return recordRestock(tx, {
      lines,
      orderId: order.id,
      orderNumber: order.order_number,
      actor,
    });
  }

  /**
   * Tells each supplier whose work order covered a cancelled shipment not to
   * ship it. A work order still waiting in the outbox, never attempted, is
   * withdrawn instead (marked FAILED with a reason): the supplier never hears
   * of the order. The withdrawal is conditional on `attempts = 0`, the same
   * row the sender claims, so a work order already being sent is never
   * withdrawn silently: it gets the cancellation email instead.
   * Returns the ids of the cancellation emails queued.
   */
  private async withdrawWorkOrders(
    tx: Tx,
    order: LockedOrderRow,
    shipments: Array<{
      id: string;
      location: { code: string } | null;
      supplier: { name: string } | null;
      lines: Array<{ quantity: number; orderLine: { sku: string; title: string } }>;
    }>,
  ): Promise<string[]> {
    const queued: string[] = [];
    for (const shipment of shipments) {
      if (!shipment.supplier) continue;
      const workOrder = await tx.emailOutbox.findUnique({
        where: { dedupeKey: `supplier_order:${shipment.id}` },
        select: { id: true, toAddress: true },
      });
      if (!workOrder) continue; // no contact address: staff forward by hand
      const withdrawn = await tx.emailOutbox.updateMany({
        where: { id: workOrder.id, status: 'PENDING', attempts: 0 },
        data: { status: 'FAILED', lastError: 'Withdrawn: the order was cancelled before sending' },
      });
      if (withdrawn.count > 0) continue;
      const id = await queueEmail(tx, {
        kind: 'supplier_order_cancelled',
        dedupeKey: `supplier_order_cancelled:${shipment.id}`,
        to: workOrder.toAddress,
        orderId: order.id,
        rendered: supplierOrderCancelledEmail({
          orderNumber: order.order_number,
          supplierName: shipment.supplier.name,
          warehouseCode: shipment.location?.code ?? null,
          lines: shipment.lines.map((l) => ({
            title: l.orderLine.title,
            sku: l.orderLine.sku,
            quantity: l.quantity,
          })),
        }),
      });
      if (id) queued.push(id);
    }
    return queued;
  }

  private async findReplay(scopedKey: string, input: CreateRefundInput) {
    const existing = await this.prisma.refund.findUnique({
      where: { idempotencyKey: scopedKey },
      select: refundSelect,
    });
    if (!existing) return null;
    if (existing.amountMinor !== input.amountMinor || existing.reason !== input.reason) {
      throw conflict(
        'IDEMPOTENCY_KEY_REUSED',
        'This Idempotency-Key was used for a different refund',
      );
    }
    return existing;
  }

  private emitRequested(orderId: string, refund: StaffRefundRow) {
    this.events.emit('refund.requested', {
      refundId: refund.id,
      orderId,
      paymentId: refund.paymentId,
      amountMinor: refund.amountMinor,
      currency: refund.currency,
      reason: refund.reason as StaffRefundReason,
      kind: 'STAFF',
    });
  }

  private view(id: string) {
    return this.prisma.refund.findUniqueOrThrow({ where: { id }, select: refundSelect });
  }
}
