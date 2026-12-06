import { createHmac, timingSafeEqual } from 'node:crypto';
import { Logger } from '@nestjs/common';

/**
 * Settings the emails need: where links point, who receives operator alerts,
 * and the secret behind order-status links. Read from the environment each
 * call (cheap) so tests can set them per case.
 */

const DEV_LINK_SECRET = 'dev-only-order-link-secret-do-not-use-in-production';
let warned = false;

export function storefrontUrl(): string {
  return (process.env.STOREFRONT_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
}

/** Where operator alerts go (sync halted, dispute opened). Null = log only. */
export function alertEmail(): string | null {
  return process.env.STORE_ALERT_EMAIL?.trim() || null;
}

function linkSecret(): string {
  const secret = process.env.ORDER_LINK_SECRET;
  if (secret && secret.length >= 32) return secret;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('ORDER_LINK_SECRET (32+ characters) is required in production');
  }
  if (!warned) {
    new Logger('Orders').warn('ORDER_LINK_SECRET not set: using the development secret');
    warned = true;
  }
  return DEV_LINK_SECRET;
}

/**
 * The bearer token in an order's status link, for guests who have no
 * account: HMAC-SHA256 of the order id under ORDER_LINK_SECRET. Nothing is
 * stored, the API and the worker derive the same token, and rotating the
 * secret revokes every link at once.
 */
export function orderStatusToken(orderId: string): string {
  return createHmac('sha256', linkSecret()).update(`order-status:${orderId}`).digest('base64url');
}

export function verifyOrderStatusToken(orderId: string, token: string): boolean {
  const expected = Buffer.from(orderStatusToken(orderId));
  const given = Buffer.from(token);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/**
 * The storefront path of an order's status page. Also handed to the shopper
 * who placed the order (checkout view, place-order response) so the payment
 * step can return there; they receive the same link by email anyway.
 */
export function orderStatusPath(orderId: string): string {
  return `/orders/status/${orderId}/${orderStatusToken(orderId)}`;
}

export function orderStatusUrl(orderId: string): string {
  return `${storefrontUrl()}${orderStatusPath(orderId)}`;
}
