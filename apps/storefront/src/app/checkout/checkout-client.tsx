'use client';

import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { addressToForm, formToAddress, type AddressForm } from '../../lib/address';
import { callApi, type ApiFailure } from '../../lib/client-api';
import { formatMoney } from '../../lib/format';
import { orderKeyFor } from '../../lib/idempotency';
import type { CheckoutView, PlacedOrder } from '../../lib/types';
import { AddressFields } from './address-fields';
import { PaymentStep } from './payment-step';

type CheckoutResponse = { checkout: CheckoutView };

/**
 * Checkout: details → shipping → review → place order → pay.
 *
 * The browser sends only what the shopper typed (email, addresses, a rate
 * id, a discount code). Every amount on this page is the API's; placing the
 * order sends back the total the shopper was shown as `expectedTotalMinor`,
 * and the API refuses (409 TOTAL_CHANGED) if its own total differs.
 */
export function CheckoutClient({ publishableKey }: { publishableKey: string }) {
  const [checkout, setCheckout] = useState<CheckoutView | null>(null);
  const [fatal, setFatal] = useState<ApiFailure | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [email, setEmail] = useState('');
  const [shipping, setShipping] = useState<AddressForm>(addressToForm(null));
  const [billingSame, setBillingSame] = useState(true);
  const [billing, setBilling] = useState<AddressForm>(addressToForm(null));
  const [errors, setErrors] = useState<{
    shipping: Record<string, string>;
    billing: Record<string, string>;
    email?: string;
  }>({ shipping: {}, billing: {} });
  const [discountCode, setDiscountCode] = useState('');
  const [placed, setPlaced] = useState<{ statusPath: string } | null>(null);

  const adopt = useCallback((view: CheckoutView) => {
    setCheckout(view);
    if (view.status === 'COMPLETED' && view.orderStatusPath)
      setPlaced({ statusPath: view.orderStatusPath });
  }, []);

  useEffect(() => {
    void callApi<CheckoutResponse>('/checkouts', { method: 'POST' }).then((result) => {
      if (!result.ok) return setFatal(result);
      const view = result.data.checkout;
      adopt(view);
      setEmail(view.email ?? '');
      setShipping(addressToForm(view.shippingAddress));
      if (view.billingAddress) {
        setBillingSame(false);
        setBilling(addressToForm(view.billingAddress));
      }
    });
  }, [adopt]);

  const patch = async (body: Record<string, unknown>): Promise<boolean> => {
    if (!checkout) return false;
    setBusy(true);
    setError(null);
    const result = await callApi<CheckoutResponse>(
      `/checkouts/${encodeURIComponent(checkout.id)}`,
      {
        method: 'PATCH',
        body,
      },
    );
    setBusy(false);
    if (result.ok) {
      adopt(result.data.checkout);
      return true;
    }
    setError(result.message);
    return false;
  };

  const saveDetails = async (event: React.FormEvent) => {
    event.preventDefault();
    const shipTo = formToAddress(shipping);
    const billTo = billingSame ? null : formToAddress(billing);
    const emailOk = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim());
    setErrors({
      shipping: shipTo.ok ? {} : shipTo.errors,
      billing: billTo && !billTo.ok ? billTo.errors : {},
      ...(emailOk ? {} : { email: 'Enter a valid email address' }),
    });
    if (!shipTo.ok || (billTo && !billTo.ok) || !emailOk) return;
    await patch({
      email: email.trim(),
      shippingAddress: shipTo.address,
      billingAddress: billTo && billTo.ok ? billTo.address : null,
    });
  };

  const applyDiscount = async (code: string | null) => {
    const ok = await patch({ discountCode: code });
    if (ok && code === null) setDiscountCode('');
  };

  const placeOrder = async () => {
    if (!checkout || checkout.totalMinor === null) return;
    setBusy(true);
    setError(null);
    const result = await callApi<{ order: PlacedOrder }>(
      `/checkouts/${encodeURIComponent(checkout.id)}/orders`,
      {
        method: 'POST',
        headers: { 'Idempotency-Key': orderKeyFor(checkout.id, window.sessionStorage) },
        body: { expectedTotalMinor: checkout.totalMinor },
      },
    );
    setBusy(false);
    if (result.ok) {
      setPlaced({ statusPath: result.data.order.statusPath });
      return;
    }
    setError(result.message);
    // The total, the cart or the order itself moved on: show the current state.
    const refreshed = await callApi<CheckoutResponse>(
      `/checkouts/${encodeURIComponent(checkout.id)}`,
    );
    if (refreshed.ok) adopt(refreshed.data.checkout);
  };

  if (fatal) {
    return (
      <div>
        <p className="error">
          {fatal.status === 404 || fatal.code === 'CART_EMPTY'
            ? 'Your cart is empty.'
            : fatal.message}
        </p>
        <Link href="/cart">Back to your cart</Link>
      </div>
    );
  }
  if (!checkout) return <p>Preparing your checkout…</p>;

  const detailsSaved = Boolean(checkout.email && checkout.shippingAddress);
  const canPlace =
    detailsSaved &&
    checkout.purchasable &&
    checkout.shippingRateId !== null &&
    checkout.totalMinor !== null &&
    !checkout.belowMinimum &&
    !checkout.taxError;

  return (
    <div className="checkout">
      <div className="checkout-steps">
        {placed ? (
          <PaymentStep
            checkoutId={checkout.id}
            statusPath={placed.statusPath}
            email={checkout.email}
            publishableKey={publishableKey}
          />
        ) : (
          <>
            <form onSubmit={(e) => void saveDetails(e)} noValidate>
              <h2>Contact</h2>
              <label>
                Email
                <input
                  type="email"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  aria-invalid={errors.email ? true : undefined}
                />
                {errors.email && <span className="error">{errors.email}</span>}
              </label>
              <h2>Shipping address</h2>
              <AddressFields
                prefix="shipping"
                value={shipping}
                errors={errors.shipping}
                onChange={setShipping}
              />
              <label className="inline">
                <input
                  type="checkbox"
                  checked={billingSame}
                  onChange={(e) => setBillingSame(e.target.checked)}
                />{' '}
                Billing address is the same
              </label>
              {!billingSame && (
                <>
                  <h2>Billing address</h2>
                  <AddressFields
                    prefix="billing"
                    value={billing}
                    errors={errors.billing}
                    onChange={setBilling}
                  />
                </>
              )}
              <button type="submit" disabled={busy}>
                {detailsSaved ? 'Update details' : 'Continue to shipping'}
              </button>
            </form>

            {detailsSaved && (
              <section>
                <h2>Shipping method</h2>
                {checkout.shippingOptions.length === 0 ? (
                  <p className="error">No shipping method is available for this order.</p>
                ) : (
                  <ul className="rates">
                    {checkout.shippingOptions.map((option) => (
                      <li key={option.rateId}>
                        <label className="inline">
                          <input
                            type="radio"
                            name="rate"
                            checked={checkout.shippingRateId === option.rateId}
                            disabled={busy}
                            onChange={() => void patch({ shippingRateId: option.rateId })}
                          />{' '}
                          {option.name} —{' '}
                          {option.amountMinor === 0
                            ? 'Free'
                            : formatMoney(option.amountMinor, checkout.currency)}
                        </label>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}
          </>
        )}
      </div>

      <aside className="summary">
        <h2>Order summary</h2>
        <ul className="summary-lines">
          {checkout.lines.map((line) => (
            <li key={line.variantId}>
              <span>
                {line.title} × {line.quantity}
                {Object.values(line.options).length > 0 && (
                  <span className="rule"> ({Object.values(line.options).join(', ')})</span>
                )}
              </span>
              <span>{formatMoney(line.lineTotalMinor, line.currency)}</span>
              {line.problem && <span className="error">{line.problem.message}</span>}
            </li>
          ))}
        </ul>
        <dl>
          <dt>Subtotal</dt>
          <dd>{formatMoney(checkout.subtotalMinor, checkout.currency)}</dd>
          {checkout.discount && (
            <>
              <dt>Discount ({checkout.discount.code})</dt>
              <dd>−{formatMoney(checkout.discount.amountMinor, checkout.currency)}</dd>
            </>
          )}
          <dt>Shipping</dt>
          <dd>
            {checkout.shippingMinor === null
              ? 'Choose a method'
              : formatMoney(checkout.shippingMinor, checkout.currency)}
          </dd>
          <dt>Tax</dt>
          <dd>
            {checkout.taxMinor === null
              ? 'Calculated after address'
              : formatMoney(checkout.taxMinor, checkout.currency)}
          </dd>
          <dt className="total">Total</dt>
          <dd className="total">
            {checkout.totalMinor === null
              ? '—'
              : formatMoney(checkout.totalMinor, checkout.currency)}
          </dd>
        </dl>
        {checkout.taxError && <p className="error">{checkout.taxError}</p>}
        {checkout.belowMinimum && <p className="error">Orders must total at least $0.50.</p>}
        {checkout.reservation.expiresAt && !placed && (
          <p className="rule">
            {checkout.reservation.expired
              ? 'Your hold on these items expired; we’ll try to hold them again when you continue.'
              : `Items held for you until ${new Date(checkout.reservation.expiresAt).toLocaleTimeString()}.`}
          </p>
        )}

        {!placed && (
          <>
            <form
              className="discount"
              onSubmit={(e) => {
                e.preventDefault();
                if (discountCode.trim()) void applyDiscount(discountCode.trim());
              }}
            >
              <label>
                Discount code
                <input
                  value={discountCode}
                  onChange={(e) => setDiscountCode(e.target.value)}
                  maxLength={40}
                />
              </label>
              <button type="submit" disabled={busy || !discountCode.trim()}>
                Apply
              </button>
              {checkout.discount && (
                <button type="button" className="link" onClick={() => void applyDiscount(null)}>
                  Remove {checkout.discount.code}
                </button>
              )}
            </form>
            {checkout.discountError && <p className="error">{checkout.discountError}</p>}
            {!checkout.purchasable && (
              <p className="error">
                Some items can’t be bought as they stand. <Link href="/cart">Review your cart</Link>
              </p>
            )}
            <button type="button" onClick={() => void placeOrder()} disabled={!canPlace || busy}>
              {busy ? 'Working…' : 'Place order and pay'}
            </button>
          </>
        )}
        <div aria-live="polite">{error && <p className="error">{error}</p>}</div>
      </aside>
    </div>
  );
}
