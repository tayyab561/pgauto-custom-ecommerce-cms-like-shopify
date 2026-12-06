/**
 * Shapes of the cart, checkout and order responses the browser receives
 * (apps/api/src/checkout, payments, orders). Money is integer minor units;
 * every amount here was computed by the API — the storefront displays it and
 * never adds anything up itself.
 */
import type { UsAddress } from '@pgautohub/shared/browser';

export type Availability = 'IN_STOCK' | 'OUT_OF_STOCK' | 'UNAVAILABLE';

export interface LineProblem {
  code: string;
  message: string;
}

export interface PricedLine {
  variantId: string;
  sku: string;
  title: string;
  options: Record<string, string>;
  quantity: number;
  unitPriceMinor: number;
  addedAtPriceMinor: number;
  priceChanged: boolean;
  lineTotalMinor: number;
  currency: string;
  availability: Availability;
  minQuantity: number;
  quantityStep: number;
  problem: LineProblem | null;
}

export interface CartView {
  id: string;
  currency: string;
  lines: PricedLine[];
  itemCount: number;
  subtotalMinor: number;
  purchasable: boolean;
  checkoutId: string | null;
}

export interface CheckoutView {
  id: string;
  status: 'OPEN' | 'COMPLETED' | string;
  orderId: string | null;
  orderStatusPath: string | null;
  email: string | null;
  shippingAddress: UsAddress | null;
  billingAddress: UsAddress | null;
  shippingRateId: string | null;
  currency: string;
  lines: PricedLine[];
  purchasable: boolean;
  subtotalMinor: number;
  shippingOptions: Array<{ rateId: string; name: string; amountMinor: number }>;
  shippingMinor: number | null;
  taxMinor: number | null;
  taxError: string | null;
  discount: { code: string; amountMinor: number } | null;
  discountError: string | null;
  totalMinor: number | null;
  belowMinimum: boolean;
  reservation: { heldUnits: number; expiresAt: string | null; expired: boolean };
}

export interface PlacedOrder {
  id: string;
  orderNumber: string | number;
  status: string;
  totalMinor: number;
  currency: string;
  statusPath: string;
}

export interface OrderLine {
  id: string;
  title: string;
  sku: string;
  optionsSnapshot: Record<string, string> | null;
  quantity: number;
  unitPriceMinor: number;
  totalMinor: number;
}

export interface Shipment {
  id: string;
  status: string;
  carrier: string | null;
  trackingNumber: string | null;
  shippedAt: string | null;
  deliveredAt: string | null;
}

/** What a customer may see of an order (account history and the status link). */
export interface CustomerOrder {
  id: string;
  orderNumber: string | number;
  status: string;
  email: string;
  currency: string;
  subtotalMinor: number;
  discountMinor: number;
  discountCode: string | null;
  shippingMinor: number;
  taxMinor: number;
  totalMinor: number;
  refundedMinor: number;
  shippingMethod: string | null;
  shippingAddress: UsAddress | null;
  placedAt: string | null;
  paidAt: string | null;
  fulfilledAt: string | null;
  lines: OrderLine[];
  shipments: Shipment[];
}

export interface CustomerOrderSummary {
  id: string;
  orderNumber: string | number;
  status: string;
  currency: string;
  totalMinor: number;
  placedAt: string | null;
  lineCount: number;
}
