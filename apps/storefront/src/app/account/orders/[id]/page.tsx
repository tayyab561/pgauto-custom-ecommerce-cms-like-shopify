import { pageTitle } from '../../../../lib/site';
import { AccountOrderClient } from './account-order-client';

export const metadata = { title: pageTitle('Order') };

export default async function AccountOrderPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <AccountOrderClient orderId={id} />;
}
