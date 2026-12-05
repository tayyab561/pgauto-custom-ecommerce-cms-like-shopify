import type { Prisma } from '@pgautohub/db';
import {
  type AvailabilityStatus,
  type Money,
  add,
  money,
  multiply,
  quantityRuleViolation,
} from '@pgautohub/shared';
import type { AvailabilitySnapshot } from '../inventory/availability.service';

/**
 * Turns cart lines into priced lines using ONLY the availability snapshot
 * for price, status and quantity rule (architecture.md, the one-truth rule:
 * the cart can never disagree with the product page or the feed, because all
 * three read the same row). The variant row supplies the label, the SKU and
 * the weight — never the price.
 */

/** What every cart/checkout read loads per line: one fixed set of queries. */
export const cartLineInclude = {
  variant: {
    select: {
      sku: true,
      weightGrams: true,
      product: { select: { title: true } },
      optionValues: {
        select: {
          optionValue: { select: { value: true, optionType: { select: { name: true } } } },
        },
      },
    },
  },
} satisfies Prisma.CartLineInclude;

export type CartLineWithVariant = Prisma.CartLineGetPayload<{ include: typeof cartLineInclude }>;

export type LineProblemCode =
  'UNAVAILABLE' | 'OUT_OF_STOCK' | 'INSUFFICIENT_STOCK' | 'QUANTITY_RULE' | 'CURRENCY';

export interface LineProblem {
  code: LineProblemCode;
  message: string;
}

export interface PricedLine {
  lineId: string;
  variantId: string;
  sku: string;
  title: string;
  options: Record<string, string>;
  quantity: number;
  /** Price when the line was added; shown so the shopper sees a change. */
  addedAtPriceMinor: number;
  unitPrice: Money;
  lineTotal: Money;
  status: AvailabilityStatus;
  availableQuantity: number;
  minQuantity: number;
  quantityStep: number;
  weightGrams: number | null;
  problem: LineProblem | null;
}

export interface PricedCart {
  lines: PricedLine[];
  subtotal: Money;
  /** Null when any line's weight is unknown (weight-based rates then don't apply). */
  weightGrams: number | null;
  /** True when every line can be bought as it stands. */
  purchasable: boolean;
}

/**
 * The snapshot as this shopper sees it: units their own checkout already
 * holds are theirs to buy, so they are added back. Without this, a shopper
 * holding the last set would see it "out of stock" on their own checkout.
 * Status is re-derived only upward (OUT_OF_STOCK → IN_STOCK), never for an
 * UNAVAILABLE variant.
 */
export function withHeld(snapshot: AvailabilitySnapshot, held: number): AvailabilitySnapshot {
  if (held <= 0 || snapshot.status === 'UNAVAILABLE') return snapshot;
  const availableQuantity = snapshot.availableQuantity + held;
  return {
    ...snapshot,
    availableQuantity,
    status: availableQuantity >= snapshot.minQuantity ? 'IN_STOCK' : snapshot.status,
  };
}

/** Units each variant has reserved for one checkout: `withHeld` input. */
export type HeldUnits = ReadonlyMap<string, number>;

export function heldByVariant(rows: Array<{ variantId: string; quantity: number }>): HeldUnits {
  const held = new Map<string, number>();
  for (const row of rows) held.set(row.variantId, (held.get(row.variantId) ?? 0) + row.quantity);
  return held;
}

/** The problem with buying `quantity` of a variant as its snapshot stands, or null. */
export function lineProblem(
  snapshot: AvailabilitySnapshot,
  quantity: number,
  currency: string,
): LineProblem | null {
  if (snapshot.status === 'UNAVAILABLE') {
    return { code: 'UNAVAILABLE', message: 'This item is not available' };
  }
  if (snapshot.status === 'OUT_OF_STOCK') {
    return { code: 'OUT_OF_STOCK', message: 'This item is out of stock' };
  }
  if (snapshot.currency !== currency) {
    return { code: 'CURRENCY', message: `This item is not sold in ${currency}` };
  }
  const rule = quantityRuleViolation(quantity, snapshot);
  if (rule) return { code: 'QUANTITY_RULE', message: rule };
  // availableQuantity is the snapshot's (it lags by up to one refresh). The
  // reservation under row lock is the hard check; this one tells the shopper
  // early. An untracked variant is IN_STOCK with no count, and is not limited.
  if (snapshot.availableQuantity > 0 && quantity > snapshot.availableQuantity) {
    return {
      code: 'INSUFFICIENT_STOCK',
      message: `Only ${snapshot.availableQuantity} available`,
    };
  }
  return null;
}

export function priceCart(
  lines: CartLineWithVariant[],
  snapshots: Map<string, AvailabilitySnapshot>,
  currency: string,
  held: HeldUnits = new Map(),
): PricedCart {
  let subtotal = money(0, currency);
  let weightGrams: number | null = 0;
  const priced: PricedLine[] = [];

  for (const line of lines) {
    const stored = snapshots.get(line.variantId);
    if (!stored) throw new Error(`No availability answer for ${line.variantId}`);
    const snapshot = withHeld(stored, held.get(line.variantId) ?? 0);
    const problem = lineProblem(snapshot, line.quantity, currency);
    // A line that can't be bought contributes nothing: its price may be the
    // fail-closed 0 of an unrefreshed variant, which must never be summed.
    const unitPrice = problem ? money(0, currency) : money(snapshot.priceMinor, snapshot.currency);
    const lineTotal = multiply(unitPrice, line.quantity);
    if (!problem) subtotal = add(subtotal, lineTotal);

    const unitWeight = line.variant.weightGrams;
    weightGrams =
      weightGrams === null || unitWeight === null ? null : weightGrams + unitWeight * line.quantity;

    const options: Record<string, string> = {};
    for (const { optionValue } of line.variant.optionValues) {
      options[optionValue.optionType.name] = optionValue.value;
    }

    priced.push({
      lineId: line.id,
      variantId: line.variantId,
      sku: line.variant.sku,
      title: line.variant.product.title,
      options,
      quantity: line.quantity,
      addedAtPriceMinor: line.unitPriceMinor,
      unitPrice,
      lineTotal,
      status: snapshot.status,
      availableQuantity: snapshot.availableQuantity,
      minQuantity: snapshot.minQuantity,
      quantityStep: snapshot.quantityStep,
      weightGrams: unitWeight,
      problem,
    });
  }

  return {
    lines: priced,
    subtotal,
    weightGrams,
    purchasable: priced.length > 0 && priced.every((line) => line.problem === null),
  };
}

/** JSON shape of a priced line for API responses. */
export function pricedLineView(line: PricedLine) {
  return {
    variantId: line.variantId,
    sku: line.sku,
    title: line.title,
    options: line.options,
    quantity: line.quantity,
    unitPriceMinor: line.unitPrice.amountMinor,
    addedAtPriceMinor: line.addedAtPriceMinor,
    priceChanged: line.problem === null && line.unitPrice.amountMinor !== line.addedAtPriceMinor,
    lineTotalMinor: line.lineTotal.amountMinor,
    currency: line.unitPrice.currency,
    availability: line.status,
    minQuantity: line.minQuantity,
    quantityStep: line.quantityStep,
    problem: line.problem,
  };
}
