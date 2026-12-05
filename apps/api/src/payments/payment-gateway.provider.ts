import { Logger, type Provider } from '@nestjs/common';
import {
  type CreatedPayment,
  type CreatedRefund,
  type GatewayEvent,
  type PaymentGateway,
  GatewayError,
  PAYMENT_GATEWAY,
  WebhookSignatureError,
} from './payment-gateway';
import { StripeGateway, createStripeClient } from './stripe-gateway';

/**
 * Stands in when Stripe keys are absent outside production, so the API and
 * worker still boot for work that doesn't touch payments. Every call fails
 * and every webhook is rejected — it can never mark anything paid.
 */
class UnconfiguredGateway implements PaymentGateway {
  readonly name = 'stripe';
  readonly signatureHeader = 'stripe-signature';

  createPayment(): Promise<CreatedPayment> {
    return Promise.reject(new GatewayError('Stripe is not configured (STRIPE_SECRET_KEY)', false));
  }
  cancelPayment(): Promise<'cancelled' | 'not_cancellable'> {
    return Promise.reject(new GatewayError('Stripe is not configured (STRIPE_SECRET_KEY)', false));
  }
  refund(): Promise<CreatedRefund> {
    return Promise.reject(new GatewayError('Stripe is not configured (STRIPE_SECRET_KEY)', false));
  }
  parseWebhook(): GatewayEvent {
    throw new WebhookSignatureError('Stripe webhooks are not configured (STRIPE_WEBHOOK_SECRET)');
  }
}

/**
 * The one payment gateway (ADR 0002: Stripe only in v1). Keys come from the
 * environment only and are never logged. Production refuses to start
 * without both, rather than taking orders it can't charge.
 */
export const paymentGatewayProvider: Provider = {
  provide: PAYMENT_GATEWAY,
  useFactory: (): PaymentGateway => {
    const secretKey = process.env.STRIPE_SECRET_KEY;
    const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
    if (secretKey && webhookSecret) {
      return new StripeGateway(createStripeClient(secretKey), webhookSecret);
    }
    if (process.env.NODE_ENV === 'production') {
      throw new Error('STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET are required in production');
    }
    new Logger('Payments').warn(
      'Stripe keys not set: payments are disabled (set STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET)',
    );
    return new UnconfiguredGateway();
  },
};
