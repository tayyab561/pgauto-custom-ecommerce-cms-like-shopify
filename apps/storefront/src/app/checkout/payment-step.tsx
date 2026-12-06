'use client';

import { useEffect, useRef, useState } from 'react';
import { callApi } from '../../lib/client-api';
import { loadStripe, type StripeClient, type StripeElements } from '../../lib/stripe-js';

/**
 * The Stripe Payment Element for a placed order. The API creates the
 * PaymentIntent for the order's stored total (the request body is empty —
 * no amount is ever sent from here) and returns its client secret; card
 * details go from Stripe's iframe straight to Stripe. The order turns PAID
 * only when Stripe's signed webhook reaches the API, never because this
 * page says so — the status page shows whatever the API knows.
 */
export function PaymentStep({
  checkoutId,
  statusPath,
  email,
  publishableKey,
}: {
  checkoutId: string;
  statusPath: string;
  email: string | null;
  publishableKey: string;
}) {
  const mountRef = useRef<HTMLDivElement>(null);
  const stripeRef = useRef<{ stripe: StripeClient; elements: StripeElements } | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'paying' | 'failed'>('loading');
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    let destroy: (() => void) | undefined;
    void (async () => {
      const created = await callApi<{ clientSecret: string }>(
        `/checkouts/${encodeURIComponent(checkoutId)}/payment`,
        { method: 'POST', body: {} },
      );
      if (cancelled) return;
      if (!created.ok) {
        if (created.code === 'ORDER_ALREADY_PAID') {
          window.location.assign(statusPath);
          return;
        }
        setError(created.message);
        setState('failed');
        return;
      }
      try {
        const stripe = await loadStripe(publishableKey);
        if (cancelled || !mountRef.current) return;
        const elements = stripe.elements({ clientSecret: created.data.clientSecret });
        const element = elements.create('payment', { layout: 'tabs' });
        element.mount(mountRef.current);
        destroy = () => element.destroy();
        stripeRef.current = { stripe, elements };
        setState('ready');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Payments are unavailable right now.');
        setState('failed');
      }
    })();
    return () => {
      cancelled = true;
      destroy?.();
    };
  }, [checkoutId, publishableKey, statusPath]);

  const pay = async () => {
    const ready = stripeRef.current;
    if (!ready) return;
    setState('paying');
    setError(null);
    const submitted = await ready.elements.submit();
    if (submitted.error) {
      setError(submitted.error.message ?? 'Please check your payment details.');
      setState('ready');
      return;
    }
    // On success Stripe navigates to return_url; we only get here on an error.
    const result = await ready.stripe.confirmPayment({
      elements: ready.elements,
      confirmParams: {
        return_url: `${window.location.origin}${statusPath}`,
        ...(email ? { receipt_email: email } : {}),
      },
    });
    setError(result.error?.message ?? 'Your payment could not be completed.');
    setState('ready');
  };

  return (
    <section className="payment">
      <h2>Payment</h2>
      <div ref={mountRef} className="payment-element" />
      {state === 'loading' && <p>Loading secure payment form…</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {(state === 'ready' || state === 'paying') && (
        <button type="button" onClick={() => void pay()} disabled={state === 'paying'}>
          {state === 'paying' ? 'Processing…' : 'Pay now'}
        </button>
      )}
      <p className="rule">Your order is held for 60 minutes while you pay.</p>
    </section>
  );
}
