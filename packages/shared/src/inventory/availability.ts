/**
 * The availability rule, as a pure function, plus the two renderings of it.
 *
 * AvailabilityService (apps/api) runs `deriveAvailability` in a queued job and
 * stores the result in `variant_availability`. The storefront's JSON-LD offer
 * and the GMC feed both render from that stored status through the mappers
 * below — they never look at stock themselves, so they cannot disagree
 * (architecture.md, the one-truth rule).
 */

export const AVAILABILITY_STATUSES = ['IN_STOCK', 'OUT_OF_STOCK', 'UNAVAILABLE'] as const;
export type AvailabilityStatus = (typeof AVAILABILITY_STATUSES)[number];

export interface AvailabilityLevelInput {
  locationCode: string;
  locationActive: boolean;
  onHand: number;
  reserved: number;
}

export interface AvailabilityInput {
  productStatus: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
  /** Null when the variant has no inventory item: treated as tracked with no stock. */
  tracked: boolean | null;
  levels: AvailabilityLevelInput[];
  /**
   * The smallest quantity that can be bought (wheels: 4). Fewer sellable
   * units than this is OUT_OF_STOCK: three wheels left is not a set, and the
   * feed must not advertise what the cart would refuse. Defaults to 1.
   */
  minQuantity?: number;
}

export interface DerivedAvailability {
  status: AvailabilityStatus;
  availableQuantity: number;
  /** Sellable units per active location, in location-code order. */
  locations: Array<{ code: string; available: number }>;
}

export function deriveAvailability(input: AvailabilityInput): DerivedAvailability {
  const locations = input.levels
    .filter((level) => level.locationActive)
    .map((level) => ({
      code: level.locationCode,
      // A reservation can exceed what a later sync reports on hand; that
      // location then has nothing to sell, not a negative amount.
      available: Math.max(0, level.onHand - level.reserved),
    }))
    .sort((a, b) => (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
  const availableQuantity = locations.reduce((sum, location) => sum + location.available, 0);

  let status: AvailabilityStatus;
  if (input.productStatus !== 'ACTIVE') status = 'UNAVAILABLE';
  else if (input.tracked === false) status = 'IN_STOCK';
  else {
    const minimum = Math.max(1, input.minQuantity ?? 1);
    status = availableQuantity >= minimum ? 'IN_STOCK' : 'OUT_OF_STOCK';
  }

  return { status, availableQuantity, locations };
}

/** schema.org Offer.availability for the product page's JSON-LD. Null = no offer. */
export function schemaOrgAvailability(status: AvailabilityStatus): string | null {
  switch (status) {
    case 'IN_STOCK':
      return 'https://schema.org/InStock';
    case 'OUT_OF_STOCK':
      return 'https://schema.org/OutOfStock';
    case 'UNAVAILABLE':
      return null;
  }
}

/** Google Merchant Center `availability` attribute. Null = leave the item out of the feed. */
export function gmcAvailability(status: AvailabilityStatus): 'in_stock' | 'out_of_stock' | null {
  switch (status) {
    case 'IN_STOCK':
      return 'in_stock';
    case 'OUT_OF_STOCK':
      return 'out_of_stock';
    case 'UNAVAILABLE':
      return null;
  }
}
