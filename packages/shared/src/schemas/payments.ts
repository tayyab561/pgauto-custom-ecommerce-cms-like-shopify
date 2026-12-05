import { z } from 'zod';

/**
 * M6 — payments. Route schemas only; gateway payloads are validated by the
 * gateway implementation that understands them (apps/api/src/payments).
 */

/**
 * `POST /checkouts/:id/payment` takes nothing. The amount is the order's
 * total, read on the server; a client-sent amount, currency or order id is a
 * 400, so a tampered request can't even be expressed.
 */
export const createPaymentSchema = z.object({}).strict();
export type CreatePaymentInput = z.infer<typeof createPaymentSchema>;

export const PAYMENT_STATUSES = [
  'PENDING',
  'AUTHORIZED',
  'CAPTURED',
  'PARTIALLY_REFUNDED',
  'REFUNDED',
  'VOIDED',
  'FAILED',
] as const;

export const listPaymentsQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    perPage: z.coerce.number().int().min(1).max(100).default(25),
    status: z.enum(PAYMENT_STATUSES).optional(),
    orderId: z.string().trim().min(1).max(64).optional(),
  })
  .strict();
export type ListPaymentsQuery = z.infer<typeof listPaymentsQuerySchema>;
