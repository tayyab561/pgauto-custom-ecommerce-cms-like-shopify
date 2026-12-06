import { formatMoney } from '../lib/format';
import type { CustomerOrder } from '../lib/types';

const STATUS_TEXT: Record<string, string> = {
  PENDING: 'Awaiting payment',
  PAID: 'Paid — being prepared',
  PARTIALLY_FULFILLED: 'Partly shipped',
  FULFILLED: 'Shipped',
  CANCELLED: 'Cancelled',
  REFUNDED: 'Refunded',
};

export function orderStatusText(status: string): string {
  return STATUS_TEXT[status] ?? status.replace(/_/g, ' ').toLowerCase();
}

/** An order as its customer sees it. All amounts are the order's stored snapshot. */
export function OrderDetails({ order }: { order: CustomerOrder }) {
  const money = (minor: number) => formatMoney(minor, order.currency);
  return (
    <article className="order">
      <p className="order-status">
        Order #{order.orderNumber} · <strong>{orderStatusText(order.status)}</strong>
        {order.placedAt && <> · placed {new Date(order.placedAt).toLocaleDateString()}</>}
      </p>
      <table className="lines">
        <thead>
          <tr>
            <th scope="col">Item</th>
            <th scope="col">Qty</th>
            <th scope="col">Total</th>
          </tr>
        </thead>
        <tbody>
          {order.lines.map((line) => (
            <tr key={line.id}>
              <td>
                {line.title}
                {line.optionsSnapshot && Object.keys(line.optionsSnapshot).length > 0 && (
                  <span className="rule"> ({Object.values(line.optionsSnapshot).join(', ')})</span>
                )}
                <span className="sku"> · {line.sku}</span>
              </td>
              <td>{line.quantity}</td>
              <td>{money(line.totalMinor)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <dl className="totals">
        <dt>Subtotal</dt>
        <dd>{money(order.subtotalMinor)}</dd>
        {order.discountMinor > 0 && (
          <>
            <dt>Discount{order.discountCode ? ` (${order.discountCode})` : ''}</dt>
            <dd>−{money(order.discountMinor)}</dd>
          </>
        )}
        <dt>Shipping{order.shippingMethod ? ` (${order.shippingMethod})` : ''}</dt>
        <dd>{money(order.shippingMinor)}</dd>
        <dt>Tax</dt>
        <dd>{money(order.taxMinor)}</dd>
        <dt className="total">Total</dt>
        <dd className="total">{money(order.totalMinor)}</dd>
        {order.refundedMinor > 0 && (
          <>
            <dt>Refunded</dt>
            <dd>−{money(order.refundedMinor)}</dd>
          </>
        )}
      </dl>
      {order.shipments.length > 0 && (
        <section>
          <h2>Shipments</h2>
          <ul>
            {order.shipments.map((shipment, i) => (
              <li key={shipment.id}>
                Package {i + 1}: {shipment.status.toLowerCase()}
                {shipment.carrier && shipment.trackingNumber && (
                  <>
                    {' '}
                    · {shipment.carrier} {shipment.trackingNumber}
                  </>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
      {order.shippingAddress && (
        <section>
          <h2>Shipping to</h2>
          <address>
            {order.shippingAddress.firstName} {order.shippingAddress.lastName}
            <br />
            {order.shippingAddress.line1}
            {order.shippingAddress.line2 && (
              <>
                <br />
                {order.shippingAddress.line2}
              </>
            )}
            <br />
            {order.shippingAddress.city}, {order.shippingAddress.region}{' '}
            {order.shippingAddress.postalCode}
          </address>
        </section>
      )}
    </article>
  );
}
