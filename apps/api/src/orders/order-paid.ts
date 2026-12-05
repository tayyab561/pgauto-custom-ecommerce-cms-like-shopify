import type { Prisma } from '@pgautohub/db';
import type { CommitResult } from '../inventory/inventory-reservations';
import { queueEmail } from '../email/email-outbox';
import { orderConfirmationEmail, supplierOrderEmail } from '../email/email-templates';
import { orderStatusUrl } from '../email/email-config';

type Tx = Prisma.TransactionClient;

export interface CreatedShipment {
  shipmentId: string;
  supplierId: string | null;
  locationId: string | null;
  units: number;
}

export interface OrderPaidResult {
  shipments: CreatedShipment[];
  emailIds: string[];
  /** Suppliers with stock in this order but no contact email: staff must forward by hand. */
  unnotifiedSuppliers: string[];
}

/**
 * What happens when an order becomes PAID (M7), inside the payment's own
 * transaction so it happens exactly once with it:
 *
 *  1. one PENDING shipment per warehouse the committed stock came from, with
 *     the units of each order line (dropship: the warehouse's supplier ships);
 *  2. the customer's confirmation email, queued in the outbox;
 *  3. one work-order email per supplier shipment, to the supplier's contact
 *     address — what to send, where, no prices.
 *
 * Lines with no committed stock (untracked variants) are left unassigned for
 * staff to put in a shipment by hand. Called with the CommitResult of
 * commitForOrder, so it sees exactly the units that were sold.
 */
export async function onOrderPaid(
  tx: Tx,
  input: { orderId: string; committed: CommitResult },
): Promise<OrderPaidResult> {
  const order = await tx.order.findUniqueOrThrow({
    where: { id: input.orderId },
    select: {
      id: true,
      orderNumber: true,
      email: true,
      currency: true,
      subtotalMinor: true,
      discountMinor: true,
      discountCode: true,
      shippingMinor: true,
      taxMinor: true,
      totalMinor: true,
      shippingMethod: true,
      shippingAddress: true,
      shipments: { select: { id: true } },
      lines: {
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          variantId: true,
          title: true,
          sku: true,
          optionsSnapshot: true,
          quantity: true,
          unitPriceMinor: true,
          totalMinor: true,
        },
      },
    },
  });

  const result: OrderPaidResult = { shipments: [], emailIds: [], unnotifiedSuppliers: [] };

  // A late payment re-runs this path for an order that may already have
  // shipments from an earlier pass: never create a second set.
  if (order.shipments.length === 0 && input.committed.levels.length > 0) {
    const locations = await tx.location.findMany({
      where: { id: { in: [...new Set(input.committed.levels.map((l) => l.locationId))] } },
      select: {
        id: true,
        code: true,
        supplier: { select: { id: true, name: true, contactEmail: true } },
      },
    });
    const lineByVariant = new Map(
      order.lines.filter((l) => l.variantId).map((l) => [l.variantId!, l]),
    );
    const supplierIds = [...new Set(locations.flatMap((l) => (l.supplier ? [l.supplier.id] : [])))];
    const supplierSkus = await tx.supplierProduct.findMany({
      where: {
        supplierId: { in: supplierIds },
        variantId: { in: input.committed.variantIds },
      },
      select: { supplierId: true, variantId: true, supplierSku: true },
    });

    for (const location of locations) {
      const levels = input.committed.levels.filter((l) => l.locationId === location.id);
      const lines = levels.flatMap((level) => {
        const line = lineByVariant.get(level.variantId);
        return line ? [{ line, units: level.units }] : [];
      });
      if (lines.length === 0) continue;
      const supplier = location.supplier;
      const shipment = await tx.shipment.create({
        data: {
          orderId: order.id,
          supplierId: supplier?.id ?? null,
          locationId: location.id,
          lines: {
            create: lines.map(({ line, units }) => ({ orderLineId: line.id, quantity: units })),
          },
        },
        select: { id: true },
      });
      const units = lines.reduce((sum, l) => sum + l.units, 0);
      result.shipments.push({
        shipmentId: shipment.id,
        supplierId: supplier?.id ?? null,
        locationId: location.id,
        units,
      });

      if (!supplier) continue; // Our own stock: nobody to notify.
      if (!supplier.contactEmail) {
        result.unnotifiedSuppliers.push(supplier.id);
        continue;
      }
      const emailId = await queueEmail(tx, {
        kind: 'supplier_order',
        dedupeKey: `supplier_order:${shipment.id}`,
        to: supplier.contactEmail,
        orderId: order.id,
        rendered: supplierOrderEmail({
          orderNumber: order.orderNumber,
          supplierName: supplier.name,
          warehouseCode: location.code,
          shippingMethod: order.shippingMethod,
          shippingAddress: order.shippingAddress,
          lines: lines.map(({ line, units }) => ({
            title: line.title,
            sku: line.sku,
            supplierSku:
              supplierSkus.find(
                (s) => s.supplierId === supplier.id && s.variantId === line.variantId,
              )?.supplierSku ?? null,
            quantity: units,
          })),
        }),
      });
      if (emailId) result.emailIds.push(emailId);
    }
  }

  const confirmation = await queueEmail(tx, {
    kind: 'order_confirmation',
    dedupeKey: `order_confirmation:${order.id}`,
    to: order.email,
    orderId: order.id,
    rendered: orderConfirmationEmail(
      {
        orderNumber: order.orderNumber,
        currency: order.currency,
        lines: order.lines.map((l) => ({
          title: l.title,
          sku: l.sku,
          options: (l.optionsSnapshot as Record<string, string> | null) ?? null,
          quantity: l.quantity,
          unitPriceMinor: l.unitPriceMinor,
          totalMinor: l.totalMinor,
        })),
        subtotalMinor: order.subtotalMinor,
        discountMinor: order.discountMinor,
        discountCode: order.discountCode,
        shippingMinor: order.shippingMinor,
        taxMinor: order.taxMinor,
        totalMinor: order.totalMinor,
        shippingMethod: order.shippingMethod,
        shippingAddress: order.shippingAddress,
      },
      orderStatusUrl(order.id),
    ),
  });
  if (confirmation) result.emailIds.unshift(confirmation);
  return result;
}
