import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@pgautohub/db';
import {
  type Actor,
  type CustomerActor,
  type ListCustomerOrdersQuery,
  type ListOrdersQuery,
  add,
  money,
  subtract,
} from '@pgautohub/shared';
import { PrismaService } from '../common/prisma.service';
import { AuthzService } from '../common/authz.service';
import { verifyOrderStatusToken } from '../email/email-config';

/**
 * Order reads (M7): the admin list and detail, a customer's history, and the
 * tokenized status page guests reach from their emails. Writes live in
 * FulfillmentService and RefundsService.
 *
 * Every read is a fixed set of queries whatever the number of rows (nested
 * selects, no per-row lookups): the tests count them.
 */
@Injectable()
export class OrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly authz: AuthzService,
  ) {}

  // -------------------------------------------------------------------------
  // Admin (order:read)
  // -------------------------------------------------------------------------

  async list(actor: Actor, query: ListOrdersQuery) {
    this.authz.require(actor, 'order:read');
    const where: Prisma.OrderWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...(query.customerId ? { customerId: query.customerId } : {}),
      ...(query.q ? searchWhere(query.q) : {}),
    };
    const [total, orders] = await this.prisma.$transaction([
      this.prisma.order.count({ where }),
      this.prisma.order.findMany({
        where,
        orderBy: [{ placedAt: { sort: 'desc', nulls: 'last' } }, { id: 'asc' }],
        skip: (query.page - 1) * query.perPage,
        take: query.perPage,
        select: {
          id: true,
          orderNumber: true,
          status: true,
          email: true,
          customerId: true,
          currency: true,
          totalMinor: true,
          discountCode: true,
          placedAt: true,
          paidAt: true,
          fulfilledAt: true,
          cancelledAt: true,
          _count: { select: { lines: true } },
          shipments: { select: { status: true } },
          refunds: {
            where: { status: 'SUCCEEDED' },
            select: { amountMinor: true, currency: true },
          },
        },
      }),
    ]);
    const showMoney = this.authz.can(actor, 'payment:read');
    return {
      items: orders.map(({ refunds, shipments, _count, ...order }) => ({
        ...order,
        lineCount: _count.lines,
        shipments: countByStatus(shipments),
        ...(showMoney ? { refundedMinor: sum(refunds, order.currency).amountMinor } : {}),
      })),
      total,
      page: query.page,
      perPage: query.perPage,
    };
  }

  /**
   * The whole order for staff. Payments, refunds and disputes are financial
   * records: included only for roles holding payment:read (not FULFILLMENT,
   * which needs lines, addresses and shipments to do its job).
   */
  async get(actor: Actor, id: string) {
    this.authz.require(actor, 'order:read');
    const showMoney = this.authz.can(actor, 'payment:read');
    const order = await this.prisma.order.findUnique({
      where: { id },
      select: {
        ...orderCoreSelect,
        customerId: true,
        billingAddress: true,
        note: true,
        taxProvider: true,
        taxReference: true,
        taxTransactionReference: true,
        cancelledAt: true,
        lines: { orderBy: { createdAt: 'asc' }, select: adminLineSelect },
        shipments: { orderBy: { createdAt: 'asc' }, select: adminShipmentSelect },
        ...(showMoney ? moneySelect : {}),
      },
    });
    if (!order) throw new NotFoundException('Order not found');
    const emails = await this.prisma.emailOutbox.findMany({
      where: { orderId: id },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        kind: true,
        toAddress: true,
        subject: true,
        status: true,
        attempts: true,
        lastError: true,
        sentAt: true,
        createdAt: true,
      },
    });
    const { lines, shipments, ...rest } = order;
    return {
      ...rest,
      lines: lines.map((line) => lineView(line, shipments)),
      shipments,
      emails,
      ...(showMoney && 'refunds' in order
        ? {
            refundedMinor: sum(
              (
                order.refunds as Array<{ status: string; amountMinor: number; currency: string }>
              ).filter((r) => r.status === 'SUCCEEDED'),
              order.currency,
            ).amountMinor,
          }
        : {}),
    };
  }

  // -------------------------------------------------------------------------
  // Customer: own orders, and the tokenized status page
  // -------------------------------------------------------------------------

  /**
   * A signed-in customer's orders, newest first: paid ones and any still
   * awaiting payment. An order abandoned at the payment step (cancelled
   * unpaid) is not history the customer needs to see.
   */
  async listForCustomer(customer: CustomerActor, query: ListCustomerOrdersQuery) {
    const where: Prisma.OrderWhereInput = {
      customerId: customer.id,
      OR: [{ paidAt: { not: null } }, { status: 'PENDING' }],
    };
    const [total, orders] = await this.prisma.$transaction([
      this.prisma.order.count({ where }),
      this.prisma.order.findMany({
        where,
        orderBy: [{ placedAt: 'desc' }, { id: 'asc' }],
        skip: (query.page - 1) * query.perPage,
        take: query.perPage,
        select: {
          id: true,
          orderNumber: true,
          status: true,
          currency: true,
          totalMinor: true,
          placedAt: true,
          _count: { select: { lines: true } },
          shipments: { select: { status: true } },
        },
      }),
    ]);
    return {
      items: orders.map(({ _count, shipments, ...o }) => ({
        ...o,
        lineCount: _count.lines,
        shipments: countByStatus(shipments),
      })),
      total,
      page: query.page,
      perPage: query.perPage,
    };
  }

  /** 404 unless it is this customer's order — never 403, so ids don't leak. */
  async getForCustomer(customer: CustomerActor, id: string) {
    const order = await this.customerView({ id, customerId: customer.id });
    if (!order) throw new NotFoundException('Order not found');
    return order;
  }

  /** The status page behind the link in every order email. A bad token is a plain 404. */
  async getByToken(id: string, token: string) {
    if (!verifyOrderStatusToken(id, token)) throw new NotFoundException('Order not found');
    const order = await this.customerView({ id });
    if (!order) throw new NotFoundException('Order not found');
    return order;
  }

  /** What a customer may see: no supplier, warehouse, payment ids or internal notes. */
  private async customerView(where: Prisma.OrderWhereInput) {
    const order = await this.prisma.order.findFirst({
      where,
      select: {
        ...orderCoreSelect,
        lines: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            title: true,
            sku: true,
            optionsSnapshot: true,
            quantity: true,
            unitPriceMinor: true,
            totalMinor: true,
          },
        },
        shipments: {
          where: { status: { not: 'CANCELLED' } },
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            status: true,
            carrier: true,
            trackingNumber: true,
            shippedAt: true,
            deliveredAt: true,
            lines: { select: { orderLineId: true, quantity: true } },
          },
        },
        refunds: { where: { status: 'SUCCEEDED' }, select: { amountMinor: true, currency: true } },
      },
    });
    if (!order) return null;
    const { refunds, ...rest } = order;
    return { ...rest, refundedMinor: sum(refunds, order.currency).amountMinor };
  }
}

// ---------------------------------------------------------------------------

const orderCoreSelect = {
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
  paidAt: true,
  fulfilledAt: true,
} satisfies Prisma.OrderSelect;

const adminLineSelect = {
  id: true,
  variantId: true,
  title: true,
  sku: true,
  optionsSnapshot: true,
  quantity: true,
  unitPriceMinor: true,
  totalMinor: true,
} satisfies Prisma.OrderLineSelect;

const adminShipmentSelect = {
  id: true,
  status: true,
  carrier: true,
  trackingNumber: true,
  shippedAt: true,
  deliveredAt: true,
  cancelledAt: true,
  createdAt: true,
  supplier: { select: { id: true, code: true, name: true } },
  location: { select: { id: true, code: true, name: true } },
  lines: { select: { orderLineId: true, quantity: true } },
} satisfies Prisma.ShipmentSelect;

const moneySelect = {
  payments: {
    orderBy: { createdAt: 'asc' as const },
    select: {
      id: true,
      gateway: true,
      gatewayPaymentId: true,
      status: true,
      amountMinor: true,
      currency: true,
      createdAt: true,
    },
  },
  refunds: {
    orderBy: { createdAt: 'asc' as const },
    select: {
      id: true,
      kind: true,
      status: true,
      amountMinor: true,
      currency: true,
      reason: true,
      note: true,
      requestedById: true,
      gatewayRefundId: true,
      reversesTax: true,
      taxReversalReference: true,
      createdAt: true,
    },
  },
  disputes: {
    orderBy: { createdAt: 'asc' as const },
    select: {
      id: true,
      gatewayDisputeId: true,
      status: true,
      amountMinor: true,
      currency: true,
      reason: true,
      closedAt: true,
      createdAt: true,
    },
  },
} satisfies Prisma.OrderSelect;

type ShipmentForLines = { status: string; lines: Array<{ orderLineId: string; quantity: number }> };

/** A line with how much of it is shipped and how much no shipment covers yet. */
function lineView<L extends { id: string; quantity: number }>(
  line: L,
  shipments: ShipmentForLines[],
) {
  let assigned = 0;
  let shipped = 0;
  for (const shipment of shipments) {
    if (shipment.status === 'CANCELLED') continue;
    for (const sl of shipment.lines) {
      if (sl.orderLineId !== line.id) continue;
      assigned += sl.quantity;
      if (shipment.status === 'SHIPPED' || shipment.status === 'DELIVERED') shipped += sl.quantity;
    }
  }
  return {
    ...line,
    shippedQuantity: shipped,
    unassignedQuantity: Math.max(0, line.quantity - assigned),
  };
}

function countByStatus(shipments: Array<{ status: string }>): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const s of shipments) counts[s.status] = (counts[s.status] ?? 0) + 1;
  return counts;
}

function sum(rows: Array<{ amountMinor: number; currency: string }>, currency: string) {
  return rows.reduce(
    (total, r) => add(total, money(r.amountMinor, r.currency)),
    money(0, currency),
  );
}

function searchWhere(q: string): Prisma.OrderWhereInput {
  const number = /^#?(\d{1,9})$/.exec(q);
  if (number) return { orderNumber: Number(number[1]) };
  return { email: { contains: q.toLowerCase(), mode: 'insensitive' } };
}

/** What is still refundable on a payment: captured minus refunds pending or done. */
export function refundableOf(
  payment: { amountMinor: number; currency: string },
  refunds: Array<{ amountMinor: number; currency: string; status: string }>,
) {
  const committed = refunds.filter((r) => r.status !== 'FAILED');
  return subtract(money(payment.amountMinor, payment.currency), sum(committed, payment.currency));
}
