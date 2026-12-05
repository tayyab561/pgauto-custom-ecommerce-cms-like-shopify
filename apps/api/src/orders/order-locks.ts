import { NotFoundException } from '@nestjs/common';
import type { Prisma } from '@pgautohub/db';

type Tx = Prisma.TransactionClient;

export interface LockedOrderRow {
  id: string;
  order_number: number;
  status: string;
  email: string;
  currency: string;
  total_minor: number;
  tax_reference: string | null;
}

/**
 * Locks an order row (SELECT … FOR UPDATE). Every M7 write locks the order
 * first, then its paying payment, then inventory levels — the same order the
 * payment webhook takes (order, payment, reservations, levels), so staff
 * actions and webhooks for one order serialize instead of deadlocking.
 */
export async function lockOrder(tx: Tx, orderId: string): Promise<LockedOrderRow> {
  const rows = await tx.$queryRaw<LockedOrderRow[]>`
    SELECT id, order_number, status::text AS status, email, currency, total_minor, tax_reference
    FROM orders WHERE id = ${orderId} FOR UPDATE`;
  const row = rows[0];
  if (!row) throw new NotFoundException('Order not found');
  return row;
}

export interface PayingPaymentRow {
  id: string;
  amount_minor: number;
  currency: string;
  status: string;
}

/**
 * The payment whose succeeded webhook paid this order (not a duplicate or a
 * mismatched one, which the system refunds on its own), locked. Null for an
 * order that was never paid.
 */
export async function lockPayingPayment(tx: Tx, orderId: string): Promise<PayingPaymentRow | null> {
  const rows = await tx.$queryRaw<PayingPaymentRow[]>`
    SELECT p.id, p.amount_minor, p.currency, p.status::text AS status
    FROM payments p
    WHERE p.order_id = ${orderId}
      AND EXISTS (
        SELECT 1 FROM payment_webhook_events e
        WHERE e.gateway = p.gateway AND e.gateway_payment_id = p.gateway_payment_id
          AND e.outcome IN ('paid', 'late_paid'))
    ORDER BY p.created_at
    LIMIT 1
    FOR UPDATE OF p`;
  return rows[0] ?? null;
}
