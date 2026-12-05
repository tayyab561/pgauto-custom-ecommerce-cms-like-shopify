import type { Prisma } from '@pgautohub/db';

type Tx = Prisma.TransactionClient;

/** Statuses fulfillment moves between. CANCELLED and REFUNDED are left alone. */
const FULFILLMENT_STATUSES = ['PAID', 'PARTIALLY_FULFILLED', 'FULFILLED'] as const;
type FulfillmentStatus = (typeof FULFILLMENT_STATUSES)[number];

export interface StatusChange {
  from: string;
  to: string;
}

/**
 * Re-derives a paid order's fulfillment status from its shipments, under the
 * order's row lock (the caller holds it):
 *
 *   no unit shipped        → PAID
 *   some units shipped     → PARTIALLY_FULFILLED
 *   every unit shipped     → FULFILLED (fulfilled_at set once)
 *
 * "Shipped" = in a SHIPPED or DELIVERED shipment. Returns the change, or null
 * when the status stays. CANCELLED and REFUNDED orders are never moved.
 */
export async function recomputeFulfillment(
  tx: Tx,
  order: { id: string; status: string },
): Promise<StatusChange | null> {
  if (!(FULFILLMENT_STATUSES as readonly string[]).includes(order.status)) return null;
  const [ordered, shipped] = await Promise.all([
    tx.orderLine.aggregate({ where: { orderId: order.id }, _sum: { quantity: true } }),
    tx.shipmentLine.aggregate({
      where: { shipment: { orderId: order.id, status: { in: ['SHIPPED', 'DELIVERED'] } } },
      _sum: { quantity: true },
    }),
  ]);
  const total = ordered._sum.quantity ?? 0;
  const done = shipped._sum.quantity ?? 0;
  const next: FulfillmentStatus =
    done === 0 ? 'PAID' : done >= total ? 'FULFILLED' : 'PARTIALLY_FULFILLED';
  if (next === order.status) return null;
  await tx.order.update({
    where: { id: order.id },
    data: { status: next, ...(next === 'FULFILLED' ? { fulfilledAt: new Date() } : {}) },
  });
  return { from: order.status, to: next };
}
