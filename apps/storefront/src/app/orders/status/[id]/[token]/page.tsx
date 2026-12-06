import { buildMetadata } from '../../../../../lib/seo';
import { OrderStatusClient } from './order-status-client';

interface Props {
  params: Promise<{ id: string; token: string }>;
}

// A bearer link: never indexed, never cached, and the token is not sent onward as a Referer.
export const metadata = {
  ...buildMetadata({ title: 'Your order', path: '/orders/status', noindex: true }),
  referrer: 'no-referrer' as const,
};

export default async function OrderStatusPage({ params }: Props) {
  const { id, token } = await params;
  return (
    <section>
      <h1>Your order</h1>
      <OrderStatusClient orderId={id} token={token} />
    </section>
  );
}
