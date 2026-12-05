import { z } from 'zod';
import { DISCOUNT_KINDS, normalizeDiscountCode } from '../checkout/discounts';

/**
 * M7 — orders, fulfillment, refunds, discount codes. Route schemas only.
 * Every body is `.strict()`: a request carrying a field the server computes
 * (a price, a total, a status, a refundable amount) is a 400, not ignored.
 */

const id = z.string().trim().min(1).max(64);
const text = (max: number) => z.string().trim().min(1).max(max);
const minor = z.number().int().min(0).max(100_000_000);

export const ORDER_STATUSES = [
  'PENDING',
  'PAID',
  'PARTIALLY_FULFILLED',
  'FULFILLED',
  'CANCELLED',
  'REFUNDED',
] as const;
export type OrderStatusName = (typeof ORDER_STATUSES)[number];

// ---------------------------------------------------------------------------
// Discount codes
// ---------------------------------------------------------------------------

/** What a shopper types: normalized to the stored form (upper case). */
export const discountCodeInputSchema = z
  .string()
  .trim()
  .max(40)
  .transform(normalizeDiscountCode)
  .pipe(z.string().regex(/^[A-Z0-9_-]{3,40}$/, 'Codes are 3–40 letters, digits, - or _'));

const discountWindow = <T extends { startsAt?: Date | null; endsAt?: Date | null }>(v: T) =>
  !v.startsAt || !v.endsAt || v.startsAt < v.endsAt;

export const createDiscountCodeSchema = z
  .object({
    code: discountCodeInputSchema,
    description: text(200).optional(),
    kind: z.enum(DISCOUNT_KINDS),
    /** PERCENTAGE: basis points 1–10000 (1000 = 10%). FIXED: minor units. */
    value: z.number().int().min(1).max(100_000_000),
    currency: z.literal('USD').default('USD'),
    minSubtotalMinor: minor.nullable().default(null),
    usageLimit: z.number().int().min(1).max(1_000_000).nullable().default(null),
    startsAt: z.coerce.date().nullable().default(null),
    endsAt: z.coerce.date().nullable().default(null),
    isActive: z.boolean().default(true),
  })
  .strict()
  .refine((v) => v.kind !== 'PERCENTAGE' || v.value <= 10_000, {
    message: 'A percentage is at most 10000 basis points (100%)',
    path: ['value'],
  })
  .refine(discountWindow, { message: 'startsAt must be before endsAt', path: ['endsAt'] });
export type CreateDiscountCodeInput = z.infer<typeof createDiscountCodeSchema>;

/**
 * Partial update. The code and its kind are fixed once created: orders and
 * reports refer to a code by its text, and a kind change would reinterpret
 * `value`. Deactivate and create a new one instead.
 */
export const updateDiscountCodeSchema = z
  .object({
    description: text(200).nullable().optional(),
    value: z.number().int().min(1).max(100_000_000).optional(),
    minSubtotalMinor: minor.nullable().optional(),
    usageLimit: z.number().int().min(1).max(1_000_000).nullable().optional(),
    startsAt: z.coerce.date().nullable().optional(),
    endsAt: z.coerce.date().nullable().optional(),
    isActive: z.boolean().optional(),
  })
  .strict()
  .refine((v) => Object.keys(v).length > 0, 'Nothing to update')
  .refine(discountWindow, { message: 'startsAt must be before endsAt', path: ['endsAt'] });
export type UpdateDiscountCodeInput = z.infer<typeof updateDiscountCodeSchema>;

export const listDiscountCodesQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    perPage: z.coerce.number().int().min(1).max(100).default(25),
    active: z.enum(['true', 'false']).optional(),
  })
  .strict();
export type ListDiscountCodesQuery = z.infer<typeof listDiscountCodesQuerySchema>;

// ---------------------------------------------------------------------------
// Admin orders
// ---------------------------------------------------------------------------

export const listOrdersQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    perPage: z.coerce.number().int().min(1).max(100).default(25),
    status: z.enum(ORDER_STATUSES).optional(),
    customerId: id.optional(),
    /** An order number (`1042` or `#1042`) or part of an email address. */
    q: z.string().trim().min(1).max(254).optional(),
  })
  .strict();
export type ListOrdersQuery = z.infer<typeof listOrdersQuerySchema>;

/** A tracking number as carriers print them: letters, digits, spaces, dashes. */
export const shipShipmentSchema = z
  .object({
    carrier: text(50),
    trackingNumber: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9 -]{3,63}$/, 'Tracking number looks wrong'),
  })
  .strict();
export type ShipShipmentInput = z.infer<typeof shipShipmentSchema>;

/**
 * A shipment for units no warehouse shipment covers yet (untracked items, or
 * a split staff arrange by hand). Quantities are checked against what is
 * still unassigned; the warehouse, when given, must exist.
 */
export const createShipmentSchema = z
  .object({
    locationId: id.nullable().default(null),
    lines: z
      .array(z.object({ orderLineId: id, quantity: z.number().int().min(1).max(100) }).strict())
      .min(1)
      .max(50),
  })
  .strict()
  .refine((v) => new Set(v.lines.map((l) => l.orderLineId)).size === v.lines.length, {
    message: 'Each order line at most once',
    path: ['lines'],
  });
export type CreateShipmentInput = z.infer<typeof createShipmentSchema>;

export const STAFF_REFUND_REASONS = [
  'customer_request',
  'damaged',
  'not_delivered',
  'wrong_item',
  'price_adjustment',
  'other',
] as const;
export type StaffRefundReason = (typeof STAFF_REFUND_REASONS)[number];

/**
 * A staff refund. `amountMinor` is what to give back; the server checks it
 * against what is still refundable on the captured payment, under lock. No
 * currency, payment id or refundable total is accepted: those come from the
 * database.
 */
export const createRefundSchema = z
  .object({
    amountMinor: z.number().int().min(1).max(100_000_000),
    reason: z.enum(STAFF_REFUND_REASONS),
    note: text(500).optional(),
  })
  .strict();
export type CreateRefundInput = z.infer<typeof createRefundSchema>;

/**
 * Cancel a paid order that has not shipped: pending shipments are cancelled,
 * their units restocked, and whatever is still refundable is refunded.
 */
export const cancelOrderSchema = z
  .object({ reason: z.enum(STAFF_REFUND_REASONS), note: text(500).optional() })
  .strict();
export type CancelOrderInput = z.infer<typeof cancelOrderSchema>;

// ---------------------------------------------------------------------------
// Customer
// ---------------------------------------------------------------------------

export const listCustomerOrdersQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    perPage: z.coerce.number().int().min(1).max(50).default(10),
  })
  .strict();
export type ListCustomerOrdersQuery = z.infer<typeof listCustomerOrdersQuerySchema>;

/** The token in an order-status link (HMAC-SHA256, base64url). */
export const orderStatusTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);

/** An emailed one-time token (32 random bytes, base64url). */
export const oneTimeTokenSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{43}$/, 'Invalid token');
