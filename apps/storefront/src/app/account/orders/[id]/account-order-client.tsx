'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { OrderDetails } from '../../../../components/order-details';
import { callApi } from '../../../../lib/client-api';
import type { CustomerOrder } from '../../../../lib/types';

export function AccountOrderClient({ orderId }: { orderId: string }) {
  const router = useRouter();
  const [order, setOrder] = useState<CustomerOrder | null>(null);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    void callApi<CustomerOrder>(`/account/orders/${encodeURIComponent(orderId)}`).then((result) => {
      if (result.ok) setOrder(result.data);
      else if (result.status === 401) router.replace('/account/login');
      else setMissing(true);
    });
  }, [orderId, router]);

  return (
    <>
      <p>
        <Link href="/account">← All orders</Link>
      </p>
      {missing ? (
        <p className="error">Order not found.</p>
      ) : order ? (
        <OrderDetails order={order} />
      ) : (
        <p>Loading…</p>
      )}
    </>
  );
}
