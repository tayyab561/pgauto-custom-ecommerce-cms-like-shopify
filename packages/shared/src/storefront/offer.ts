import { money, multiply, type Money } from '../money';

/**
 * What a variant is advertised at, outside the buy box: the product page's
 * JSON-LD offer and the GMC feed item both call these, so the two can never
 * state a different price or URL for the same variant (architecture.md, the
 * one-truth rule; M9).
 *
 * Sets (wheels: minimum 4). The cart cannot sell one wheel, so advertising
 * the unit price would promise a price nobody can pay — Merchant Center
 * treats that as a price mismatch. The advertised offer is therefore the
 * smallest purchasable quantity: unit price × minimum quantity, stated as a
 * merchant-defined multipack in the feed (`g:multipack`) and as
 * `eligibleQuantity` in JSON-LD. The buy box shows the same "Set of 4" price.
 */

export interface OfferSource {
  /** Unit price from the availability snapshot. */
  priceMinor: number;
  currency: string;
  /** From the snapshot too (the product's quantity rule). */
  minQuantity: number;
}

/** The smallest quantity that can be bought: 1, or the set size. */
export function offerPackSize(source: Pick<OfferSource, 'minQuantity'>): number {
  return Math.max(1, Math.trunc(source.minQuantity));
}

/** The price of the smallest purchasable quantity, via the money utils. */
export function offerPrice(source: OfferSource): Money {
  return multiply(money(source.priceMinor, source.currency), offerPackSize(source));
}

/**
 * The URL an offer points at. A product with several variants links to the
 * variant (`?variant=`), so the landing page opens on the advertised one;
 * the canonical still drops the parameter (storefront.md).
 */
export function offerUrl(productUrl: string, variantId: string, variantCount: number): string {
  return variantCount > 1 ? `${productUrl}?variant=${encodeURIComponent(variantId)}` : productUrl;
}
