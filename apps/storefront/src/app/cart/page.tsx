import { buildMetadata } from '../../lib/seo';
import { CartClient } from './cart-client';

export const metadata = buildMetadata({ title: 'Your cart', path: '/cart', noindex: true });

export default function CartPage() {
  return (
    <section>
      <h1>Your cart</h1>
      <CartClient />
    </section>
  );
}
