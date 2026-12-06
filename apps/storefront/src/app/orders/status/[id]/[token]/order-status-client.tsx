'use client';

import { useEffect, useState } from 'react';
import { OrderDetails } from '../../../../../components/order-details';
import { callApi } from '../../../../../lib/client-api';
import type { CustomerOrder } from '../../../../../lib/types';

/** How long to wait for Stripe's webhook after a successful redirect: 20 × 3 s. */
const POLLS = 20;
const POLL_MS = 3000;

/**
 * The order-status page behind every order email, and where Stripe returns
 * the shopper after paying. "Paid" is shown only once the API says so (the
 * signed webhook, not the redirect, marks an order paid); until then a
 * returning shopper sees "confirming" while this page re-checks.
 */
export function OrderStatusClient({ orderId, token }: { orderId: string; token: string }) {
  const [order, setOrder] = useState<CustomerOrder | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [redirectStatus, setRedirectStatus] = useState<string | null>(null);

  useEffect(() => {
    const status = new URLSearchParams(window.location.search).get('redirect_status');
    setRedirectStatus(status);
    if (status) {
      // Drop Stripe's client secret from the address bar and history.
      window.history.replaceState(null, '', window.location.pathname);
    }

    let polls = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      const result = await callApi<CustomerOrder>(
        `/order-status/${encodeURIComponent(orderId)}/${encodeURIComponent(token)}`,
      );
      if (!result.ok) {
        setError(
          result.status === 404
            ? 'We couldn’t find that order. Check the link in your email.'
            : result.message,
        );
        return;
      }
      setOrder(result.data);
      if (result.data.status === 'PENDING' && status === 'succeeded' && polls < POLLS) {
        polls += 1;
        timer = setTimeout(() => void load(), POLL_MS);
      }
    };
    void load();
    return () => clearTimeout(timer);
  }, [orderId, token]);

  if (error) return <p className="error">{error}</p>;
  if (!order) return <p>Loading your order…</p>;

  return (
    <>
      {order.status === 'PENDING' && redirectStatus === 'succeeded' && (
        <p className="notice" aria-live="polite">
          Thank you! We’re confirming your payment — this page updates automatically.
        </p>
      )}
      {order.status === 'PENDING' && redirectStatus === 'processing' && (
        <p className="notice">Your payment is processing. We’ll email you when it’s confirmed.</p>
      )}
      {order.status === 'PENDING' && redirectStatus === 'failed' && (
        <p className="error">
          Your payment didn’t go through. Please return to checkout and try again.
        </p>
      )}
      {order.status === 'PAID' && redirectStatus && (
        <p className="notice">
          Thank you — your payment is confirmed. A receipt is on its way to {order.email}.
        </p>
      )}
      <OrderDetails order={order} />
    </>
  );
}
