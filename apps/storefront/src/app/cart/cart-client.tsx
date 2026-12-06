'use client';

import Link from 'next/link';
import { useEffect, useState } from 'react';
import { quantityChoices } from '@pgautohub/shared/browser';
import { callApi } from '../../lib/client-api';
import { formatMoney, quantityRuleLabel } from '../../lib/format';
import type { CartView, PricedLine } from '../../lib/types';

/** The shopper's cart. Every amount shown is the API's (snapshot prices, server subtotal). */
export function CartClient() {
  const [cart, setCart] = useState<CartView | null | undefined>(undefined);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void callApi<{ cart: CartView | null }>('/carts/current').then((result) => {
      if (result.ok) setCart(result.data.cart);
      else {
        setCart(null);
        setError(result.message);
      }
    });
  }, []);

  const change = async (line: PricedLine, quantity: number | null) => {
    setBusy(true);
    setError(null);
    const path = `/carts/current/lines/${encodeURIComponent(line.variantId)}`;
    const result =
      quantity === null
        ? await callApi<{ cart: CartView }>(path, { method: 'DELETE' })
        : await callApi<{ cart: CartView }>(path, { method: 'PUT', body: { quantity } });
    if (result.ok) setCart(result.data.cart);
    else setError(result.message);
    setBusy(false);
  };

  if (cart === undefined) return <p>Loading your cart…</p>;
  if (!cart || cart.lines.length === 0) {
    return (
      <>
        {error && <p className="error">{error}</p>}
        <p>
          Your cart is empty. <Link href="/search">Browse products</Link>
        </p>
      </>
    );
  }

  return (
    <>
      <table className="lines">
        <thead>
          <tr>
            <th scope="col">Item</th>
            <th scope="col">Price</th>
            <th scope="col">Quantity</th>
            <th scope="col">Total</th>
            <th scope="col">
              <span className="sr-only">Remove</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {cart.lines.map((line) => {
            const rule = quantityRuleLabel(line.minQuantity, line.quantityStep);
            const choices = quantityChoices(line, 25);
            if (!choices.includes(line.quantity)) choices.push(line.quantity);
            return (
              <tr key={line.variantId}>
                <td>
                  <strong>{line.title}</strong>
                  {Object.entries(line.options).map(([name, value]) => (
                    <span key={name} className="option-value">
                      {' '}
                      · {name}: {value}
                    </span>
                  ))}
                  {rule && <p className="rule">{rule}</p>}
                  {line.priceChanged && (
                    <p className="notice">
                      Price changed from {formatMoney(line.addedAtPriceMinor, line.currency)}
                    </p>
                  )}
                  {line.problem && <p className="error">{line.problem.message}</p>}
                </td>
                <td>{formatMoney(line.unitPriceMinor, line.currency)}</td>
                <td>
                  <label className="sr-only" htmlFor={`qty-${line.variantId}`}>
                    Quantity for {line.title}
                  </label>
                  <select
                    id={`qty-${line.variantId}`}
                    value={line.quantity}
                    disabled={busy}
                    onChange={(e) => void change(line, Number(e.target.value))}
                  >
                    {choices
                      .sort((a, b) => a - b)
                      .map((q) => (
                        <option key={q} value={q}>
                          {q}
                        </option>
                      ))}
                  </select>
                </td>
                <td>{formatMoney(line.lineTotalMinor, line.currency)}</td>
                <td>
                  <button
                    type="button"
                    className="link"
                    disabled={busy}
                    onClick={() => void change(line, null)}
                  >
                    Remove
                  </button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {error && <p className="error">{error}</p>}
      <div className="summary">
        <p>
          Subtotal <strong>{formatMoney(cart.subtotalMinor, cart.currency)}</strong>
        </p>
        <p className="rule">Shipping, tax and discounts are calculated at checkout.</p>
        {cart.purchasable ? (
          <Link className="button" href="/checkout">
            Check out
          </Link>
        ) : (
          <p className="error">Fix the items marked above to check out.</p>
        )}
      </div>
    </>
  );
}
