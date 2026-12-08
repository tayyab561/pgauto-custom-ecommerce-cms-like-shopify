import { z } from 'zod';
import { AVAILABILITY_STATUSES } from '../inventory/availability';
import { MAX_SUPPLIER_QUANTITY } from '../inventory/supplier-profiles';

/** Boundary validation for inventory and supplier-sync routes. */

const id = z.string().trim().min(1).max(64);

/**
 * A manual stock change at one location. `delta` adds or removes units;
 * `set` states the new on-hand count (the service records the difference).
 * A note is required: the ledger row is the only explanation anyone will see.
 */
export const adjustInventorySchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('delta'),
      variantId: id,
      locationId: id,
      quantity: z
        .number()
        .int('Quantity must be a whole number')
        .min(-MAX_SUPPLIER_QUANTITY)
        .max(MAX_SUPPLIER_QUANTITY)
        .refine((q) => q !== 0, 'A delta of 0 changes nothing'),
      note: z.string().trim().min(1, 'Say why').max(500),
    })
    .strict(),
  z
    .object({
      mode: z.literal('set'),
      variantId: id,
      locationId: id,
      quantity: z.number().int('Quantity must be a whole number').min(0).max(MAX_SUPPLIER_QUANTITY),
      note: z.string().trim().min(1, 'Say why').max(500),
    })
    .strict(),
]);
export type AdjustInventoryInput = z.infer<typeof adjustInventorySchema>;

const page = z.coerce.number().int().min(1).default(1);
const perPage = z.coerce.number().int().min(1).max(100).default(50);

export const listLevelsQuerySchema = z.object({
  page,
  perPage,
  locationId: id.optional(),
  sku: z.string().trim().min(1).max(64).optional(),
  /** Every level of one product's variants (the admin product page). */
  productId: id.optional(),
});
export type ListLevelsQuery = z.infer<typeof listLevelsQuerySchema>;

export const listLedgerQuerySchema = z.object({
  page,
  perPage,
  variantId: id.optional(),
  locationId: id.optional(),
  syncRunId: id.optional(),
});
export type ListLedgerQuery = z.infer<typeof listLedgerQuerySchema>;

export const listAvailabilityQuerySchema = z.object({
  page,
  perPage,
  status: z.enum(AVAILABILITY_STATUSES).optional(),
});
export type ListAvailabilityQuery = z.infer<typeof listAvailabilityQuerySchema>;

export const SUPPLIER_SYNC_STATUSES = [
  'ANALYZING',
  'PREVIEW_READY',
  'HALTED',
  'APPLYING',
  'APPLIED',
  'ROLLING_BACK',
  'ROLLED_BACK',
  'FAILED',
] as const;
export type SupplierSyncStatus = (typeof SUPPLIER_SYNC_STATUSES)[number];

export const listSyncRunsQuerySchema = z.object({
  page,
  perPage: z.coerce.number().int().min(1).max(100).default(25),
  supplierId: id.optional(),
  status: z.enum(SUPPLIER_SYNC_STATUSES).optional(),
});
export type ListSyncRunsQuery = z.infer<typeof listSyncRunsQuerySchema>;
