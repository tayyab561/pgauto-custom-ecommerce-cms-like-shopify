'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { orderStatusText } from '../../components/order-details';
import { callApi } from '../../lib/client-api';
import { formatMoney } from '../../lib/format';
import type { CustomerOrderSummary } from '../../lib/types';

interface OrdersPage {
  items: CustomerOrderSummary[];
  total: number;
  page: number;
  perPage: number;
}

/** Order history for the signed-in customer; signed-out visitors are sent to sign in. */
export function AccountClient() {
  const router = useRouter();
  const [me, setMe] = useState<{ email: string } | null>(null);
  const [orders, setOrders] = useState<OrdersPage | null>(null);
  const [page, setPage] = useState(1);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    void callApi<{ email: string }>('/auth/customer/me').then((result) => {
      if (result.ok) setMe(result.data);
      else router.replace('/account/login');
    });
  }, [router]);

  useEffect(() => {
    if (!me) return;
    void callApi<OrdersPage>(`/account/orders?page=${page}&perPage=10`).then((result) => {
      if (result.ok) setOrders(result.data);
    });
  }, [me, page]);

  const logout = async () => {
    await callApi('/auth/customer/logout', { method: 'POST' });
    router.replace('/');
    router.refresh();
  };

  const resend = async () => {
    const result = await callApi<{ alreadyVerified: boolean }>(
      '/auth/customer/verify-email/resend',
      {
        method: 'POST',
      },
    );
    setNotice(
      result.ok
        ? result.data.alreadyVerified
          ? 'Your email address is already verified.'
          : 'We’ve sent a new verification link.'
        : result.message,
    );
  };

  if (!me) return <p>Loading…</p>;
  const pages = orders ? Math.max(1, Math.ceil(orders.total / orders.perPage)) : 1;

  return (
    <>
      <h1>Your account</h1>
      <p>
        Signed in as {me.email}.{' '}
        <button type="button" className="link" onClick={() => void logout()}>
          Sign out
        </button>{' '}
        ·{' '}
        <button type="button" className="link" onClick={() => void resend()}>
          Resend verification email
        </button>
      </p>
      {notice && <p className="notice">{notice}</p>}
      <h2>Orders</h2>
      {!orders ? (
        <p>Loading orders…</p>
      ) : orders.items.length === 0 ? (
        <p>
          No orders yet. <Link href="/search">Start shopping</Link>
        </p>
      ) : (
        <>
          <table className="lines">
            <thead>
              <tr>
                <th scope="col">Order</th>
                <th scope="col">Placed</th>
                <th scope="col">Status</th>
                <th scope="col">Total</th>
              </tr>
            </thead>
            <tbody>
              {orders.items.map((order) => (
                <tr key={order.id}>
                  <td>
                    <Link href={`/account/orders/${order.id}`}>#{order.orderNumber}</Link>
                  </td>
                  <td>{order.placedAt ? new Date(order.placedAt).toLocaleDateString() : '—'}</td>
                  <td>{orderStatusText(order.status)}</td>
                  <td>{formatMoney(order.totalMinor, order.currency)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {pages > 1 && (
            <nav className="pagination" aria-label="Order pages">
              <button type="button" disabled={page <= 1} onClick={() => setPage(page - 1)}>
                ← Newer
              </button>
              <span>
                Page {page} of {pages}
              </span>
              <button type="button" disabled={page >= pages} onClick={() => setPage(page + 1)}>
                Older →
              </button>
            </nav>
          )}
        </>
      )}
    </>
  );
}
