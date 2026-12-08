import { shippingRateSchema, type ShippingRateInput } from '@pgautohub/shared/browser';
import type { FieldErrors } from './api';
import {
  moneyInput,
  readInt,
  readMoney,
  readOptionalInt,
  readOptionalMoney,
  zodErrors,
  type Parsed,
} from './form-values';

export type RateKind = 'FLAT' | 'PRICE' | 'WEIGHT';

export interface ShippingRateFields {
  name: string;
  kind: RateKind;
  amount: string;
  freeOver: string;
  isActive: boolean;
  position: string;
  minSubtotal: string;
  maxSubtotal: string;
  minWeightGrams: string;
  maxWeightGrams: string;
}

/** A row of GET /shipping-rates. */
export interface ShippingRateRecord {
  id: string;
  name: string;
  kind: RateKind;
  amountMinor: number;
  currency: string;
  freeOverMinor: number | null;
  isActive: boolean;
  position: number;
  minSubtotalMinor: number | null;
  maxSubtotalMinor: number | null;
  minWeightGrams: number | null;
  maxWeightGrams: number | null;
}

export const emptyShippingRateFields = (): ShippingRateFields => ({
  name: '',
  kind: 'FLAT',
  amount: '',
  freeOver: '',
  isActive: true,
  position: '0',
  minSubtotal: '',
  maxSubtotal: '',
  minWeightGrams: '',
  maxWeightGrams: '',
});

export function rateToFields(rate: ShippingRateRecord): ShippingRateFields {
  const int = (n: number | null) => (n === null ? '' : String(n));
  return {
    name: rate.name,
    kind: rate.kind,
    amount: moneyInput(rate.amountMinor),
    freeOver: moneyInput(rate.freeOverMinor),
    isActive: rate.isActive,
    position: String(rate.position),
    minSubtotal: moneyInput(rate.minSubtotalMinor),
    maxSubtotal: moneyInput(rate.maxSubtotalMinor),
    minWeightGrams: int(rate.minWeightGrams),
    maxWeightGrams: int(rate.maxWeightGrams),
  };
}

/**
 * The POST/PUT /shipping-rates body. The schema is strict per kind, so a FLAT
 * rate carries no range fields at all (stale range inputs from switching kind
 * are dropped, not sent).
 */
export function toShippingRatePayload(fields: ShippingRateFields): Parsed<ShippingRateInput> {
  const errors: FieldErrors = {};
  const base = {
    name: fields.name.trim(),
    amountMinor: readMoney(fields.amount, 'amountMinor', errors),
    currency: 'USD' as const,
    freeOverMinor: readOptionalMoney(fields.freeOver, 'freeOverMinor', errors),
    isActive: fields.isActive,
    position: readInt(fields.position, 'position', errors),
  };
  const body =
    fields.kind === 'PRICE'
      ? {
          kind: 'PRICE' as const,
          ...base,
          minSubtotalMinor: readOptionalMoney(fields.minSubtotal, 'minSubtotalMinor', errors),
          maxSubtotalMinor: readOptionalMoney(fields.maxSubtotal, 'maxSubtotalMinor', errors),
        }
      : fields.kind === 'WEIGHT'
        ? {
            kind: 'WEIGHT' as const,
            ...base,
            minWeightGrams: readOptionalInt(fields.minWeightGrams, 'minWeightGrams', errors),
            maxWeightGrams: readOptionalInt(fields.maxWeightGrams, 'maxWeightGrams', errors),
          }
        : { kind: 'FLAT' as const, ...base };

  const parsed = shippingRateSchema.safeParse(body);
  const all = { ...(parsed.success ? {} : zodErrors(parsed.error.issues)), ...errors };
  if (Object.keys(all).length > 0 || !parsed.success) return { ok: false, errors: all };
  return { ok: true, value: parsed.data };
}

/** One line describing when the rate applies, for the list. */
export function describeRateRule(
  rate: ShippingRateRecord,
  formatMinor: (minor: number) => string,
): string {
  const range = (min: number | null, max: number | null, unit: (n: number) => string) => {
    if (min === null && max === null) return 'any';
    if (min !== null && max !== null) return `${unit(min)} to under ${unit(max)}`;
    return min !== null ? `${unit(min)} and up` : `under ${unit(max as number)}`;
  };
  const free = rate.freeOverMinor !== null ? `; free from ${formatMinor(rate.freeOverMinor)}` : '';
  switch (rate.kind) {
    case 'PRICE':
      return `Subtotal ${range(rate.minSubtotalMinor, rate.maxSubtotalMinor, formatMinor)}${free}`;
    case 'WEIGHT':
      return `Weight ${range(rate.minWeightGrams, rate.maxWeightGrams, (g) => `${g} g`)}${free}`;
    default:
      return `Every order${free}`;
  }
}
