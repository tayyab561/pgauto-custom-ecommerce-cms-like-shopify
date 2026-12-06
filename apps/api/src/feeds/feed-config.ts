import { createHash, timingSafeEqual } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { storefrontUrl } from '../email/email-config';

/**
 * Feed settings, read from the environment on each call (cheap) so tests can
 * set them per case. Documented in .env.example.
 */

/** Shortest password accepted for the feed's Basic auth. */
export const MIN_FEED_PASSWORD_LENGTH = 16;

let warnedWeak = false;

/**
 * The storefront origin the feed links to. It must be the origin the
 * storefront's canonicals use (NEXT_PUBLIC_SITE_URL): a feed link on another
 * host is a landing-page mismatch.
 */
export function feedSiteUrl(): string {
  return storefrontUrl();
}

export function feedStoreName(): string {
  return process.env.STORE_NAME?.trim() || 'PG AutoHub';
}

/** Production feeds link only to https pages and images. */
export function feedRequiresHttps(): boolean {
  return process.env.NODE_ENV === 'production';
}

/**
 * Credentials Merchant Center's scheduled fetch sends (HTTP Basic). Null =
 * the fetch endpoint is switched off (404). Basic auth rather than a token
 * in the URL: access logs record paths, not Authorization headers.
 */
export function feedCredentials(): { username: string; password: string } | null {
  const username = process.env.GMC_FEED_USERNAME?.trim();
  const password = process.env.GMC_FEED_PASSWORD;
  if (!username || !password) return null;
  if (password.length < MIN_FEED_PASSWORD_LENGTH) {
    if (!warnedWeak) {
      new Logger('GmcFeed').warn(
        `GMC_FEED_PASSWORD is shorter than ${MIN_FEED_PASSWORD_LENGTH} characters: feed fetch disabled`,
      );
      warnedWeak = true;
    }
    return null;
  }
  return { username, password };
}

/** Checks an `Authorization: Basic …` header in constant time. */
export function basicAuthMatches(
  header: string | undefined,
  expected: { username: string; password: string },
): boolean {
  if (!header || !/^basic\s+/i.test(header)) return false;
  const decoded = Buffer.from(header.replace(/^basic\s+/i, '').trim(), 'base64').toString('utf8');
  const separator = decoded.indexOf(':');
  if (separator < 0) return false;
  // Both halves are compared, always, so timing doesn't say which was wrong.
  const userOk = sameSecret(decoded.slice(0, separator), expected.username);
  const passOk = sameSecret(decoded.slice(separator + 1), expected.password);
  return userOk && passOk;
}

function sameSecret(given: string, expected: string): boolean {
  // Hashing first gives equal-length buffers whatever was sent.
  const a = createHash('sha256').update(given).digest();
  const b = createHash('sha256').update(expected).digest();
  return timingSafeEqual(a, b);
}
