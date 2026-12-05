import { z } from 'zod';
import { MAX_LINE_QUANTITY } from '../checkout/rules';
import { discountCodeInputSchema } from './orders';

/**
 * Boundary validation for cart, checkout and shipping-rate routes (M5).
 *
 * Every shopper-facing schema is `.strict()`: a request carrying a price, a
 * total, a customer id or any other field the server computes is a 400, not
 * silently ignored. The server never reads those values anyway — strictness
 * makes a tampering attempt visible instead of merely harmless.
 */

const id = z.string().trim().min(1).max(64);

const quantity = z
  .number()
  .int('Quantity must be a whole number')
  .min(1, 'Quantity must be at least 1')
  .max(MAX_LINE_QUANTITY, `At most ${MAX_LINE_QUANTITY} per line`);

export const addCartLineSchema = z.object({ variantId: id, quantity }).strict();
export type AddCartLineInput = z.infer<typeof addCartLineSchema>;

export const setCartLineSchema = z.object({ quantity }).strict();
export type SetCartLineInput = z.infer<typeof setCartLineSchema>;

/** 50 states + DC. v1 ships to the contiguous US through dropship suppliers only. */
export const US_STATE_CODES = [
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'DC', 'FL', 'GA', 'HI', 'ID', 'IL', 'IN', 'IA',
  'KS', 'KY', 'LA', 'ME', 'MD', 'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ', 'NM',
  'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC', 'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA',
  'WV', 'WI', 'WY',
] as const; // prettier-ignore

const text = (max: number) => z.string().trim().min(1).max(max);

export const usAddressSchema = z
  .object({
    firstName: text(100),
    lastName: text(100),
    company: text(200).optional(),
    line1: text(200),
    line2: text(200).optional(),
    city: text(100),
    region: z.enum(US_STATE_CODES),
    postalCode: z
      .string()
      .trim()
      .regex(/^\d{5}(-\d{4})?$/, 'ZIP code must be 12345 or 12345-6789'),
    countryCode: z.literal('US'),
    phone: z
      .string()
      .trim()
      .regex(/^\+?[0-9 ().-]{7,20}$/, 'Phone number looks wrong')
      .optional(),
  })
  .strict();
export type UsAddress = z.infer<typeof usAddressSchema>;

/** Partial update of an open checkout. At least one field. */
export const updateCheckoutSchema = z
  .object({
    email: z.string().trim().toLowerCase().email().max(254).optional(),
    shippingAddress: usAddressSchema.optional(),
    /** Null = same as shipping. */
    billingAddress: usAddressSchema.nullable().optional(),
    shippingRateId: id.nullable().optional(),
    /** M7: a discount code to apply, or null to remove it. */
    discountCode: discountCodeInputSchema.nullable().optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'Nothing to update');
export type UpdateCheckoutInput = z.infer<typeof updateCheckoutSchema>;

/**
 * Placing an order. `expectedTotalMinor` is the total the shopper was shown:
 * the server recomputes everything and refuses (409) when its total differs.
 * It is a confirmation, never an input to the price.
 */
export const placeOrderSchema = z
  .object({ expectedTotalMinor: z.number().int().min(0).max(100_000_000) })
  .strict();
export type PlaceOrderInput = z.infer<typeof placeOrderSchema>;

/** `Idempotency-Key` header: client-generated, e.g. a UUID. */
export const idempotencyKeySchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9_-]{16,100}$/, 'Idempotency-Key must be 16–100 letters, digits, - or _');

// ---------------------------------------------------------------------------
// Shipping rates (admin, settings:write)
// ---------------------------------------------------------------------------

const minor = z.number().int().min(0).max(100_000_000);
const grams = z.number().int().min(0).max(10_000_000);

const rateBase = {
  name: text(100),
  amountMinor: minor,
  currency: z.literal('USD').default('USD'),
  freeOverMinor: minor.nullable().default(null),
  isActive: z.boolean().default(true),
  position: z.number().int().min(0).max(1000).default(0),
};

const ordered = (min: number | null, max: number | null) =>
  min === null || max === null || min < max;

/** A rate is a full replacement on update (PUT), so one schema serves both. */
export const shippingRateSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('FLAT'), ...rateBase }).strict(),
  z
    .object({
      kind: z.literal('PRICE'),
      ...rateBase,
      minSubtotalMinor: minor.nullable().default(null),
      maxSubtotalMinor: minor.nullable().default(null),
    })
    .strict()
    .refine((r) => ordered(r.minSubtotalMinor, r.maxSubtotalMinor), {
      message: 'minSubtotalMinor must be below maxSubtotalMinor',
      path: ['maxSubtotalMinor'],
    }),
  z
    .object({
      kind: z.literal('WEIGHT'),
      ...rateBase,
      minWeightGrams: grams.nullable().default(null),
      maxWeightGrams: grams.nullable().default(null),
    })
    .strict()
    .refine((r) => ordered(r.minWeightGrams, r.maxWeightGrams), {
      message: 'minWeightGrams must be below maxWeightGrams',
      path: ['maxWeightGrams'],
    }),
]);
export type ShippingRateInput = z.infer<typeof shippingRateSchema>;

// ---------------------------------------------------------------------------
// Admin cart list
// ---------------------------------------------------------------------------

export const CART_STATUSES = ['ACTIVE', 'CONVERTED', 'ABANDONED', 'MERGED'] as const;
export type CartStatus = (typeof CART_STATUSES)[number];

export const listCartsQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  perPage: z.coerce.number().int().min(1).max(100).default(25),
  status: z.enum(CART_STATUSES).optional(),
});
export type ListCartsQuery = z.infer<typeof listCartsQuerySchema>;
