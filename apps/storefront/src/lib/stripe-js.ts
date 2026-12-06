/**
 * Loads Stripe.js from js.stripe.com — PCI requires card fields to come from
 * Stripe's own script, never a bundle — and types the handful of calls the
 * payment step makes. Written here rather than adding `@stripe/stripe-js`:
 * that package is the same script-tag loader plus types, and these ~40 lines
 * cover what we use (CLAUDE.md: justify every dependency).
 */

export interface StripePaymentElement {
  mount(target: string | HTMLElement): void;
  destroy(): void;
}

export interface StripeElements {
  create(type: 'payment', options?: { layout?: 'tabs' | 'accordion' }): StripePaymentElement;
  submit(): Promise<{ error?: { message?: string } }>;
}

export interface StripeClient {
  elements(options: { clientSecret: string; appearance?: Record<string, unknown> }): StripeElements;
  confirmPayment(options: {
    elements: StripeElements;
    confirmParams: { return_url: string; receipt_email?: string };
  }): Promise<{ error?: { message?: string; type?: string } }>;
}

type StripeFactory = (publishableKey: string) => StripeClient;

const STRIPE_SRC = 'https://js.stripe.com/v3/';
let loading: Promise<StripeClient> | null = null;

export function loadStripe(publishableKey: string): Promise<StripeClient> {
  if (!/^pk_(test|live)_[A-Za-z0-9]+$/.test(publishableKey)) {
    return Promise.reject(new Error('Stripe publishable key is missing or malformed'));
  }
  loading ??= new Promise<StripeClient>((resolve, reject) => {
    const ready = () => {
      const factory = (window as unknown as { Stripe?: StripeFactory }).Stripe;
      if (factory) resolve(factory(publishableKey));
      else reject(new Error('Stripe.js loaded without defining Stripe'));
    };
    if ((window as unknown as { Stripe?: StripeFactory }).Stripe) return ready();
    const script = document.createElement('script');
    script.src = STRIPE_SRC;
    script.async = true;
    script.onload = ready;
    script.onerror = () => {
      loading = null;
      reject(new Error('Could not load Stripe.js'));
    };
    document.head.appendChild(script);
  });
  return loading;
}
