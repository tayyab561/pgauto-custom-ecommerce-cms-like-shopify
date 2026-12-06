import { buildMetadata } from '../../lib/seo';
import { CheckoutClient } from './checkout-client';

export const metadata = buildMetadata({ title: 'Checkout', path: '/checkout', noindex: true });

export default function CheckoutPage() {
  return (
    <section>
      <h1>Checkout</h1>
      {/* Read at render time (not inlined at build), so one image serves every store. */}
      <CheckoutClient
        publishableKey={
          process.env.STRIPE_PUBLISHABLE_KEY ?? process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? ''
        }
      />
    </section>
  );
}
