import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { base32Decode, base32Encode } from './base32';

/**
 * TOTP, RFC 6238. The cryptography is node:crypto's HMAC; this module only
 * implements the specified counter and truncation around it. Verified against
 * the RFC's published test vectors in totp.test.ts (ADR 0003).
 */

export interface TotpOptions {
  digits?: number;
  periodSeconds?: number;
  algorithm?: 'sha1' | 'sha256' | 'sha512';
  /** Unix seconds. Defaults to now. */
  timestamp?: number;
}

const DEFAULTS = { digits: 6, periodSeconds: 30, algorithm: 'sha1' as const };

/** 20 random bytes, base32-encoded — the size RFC 4226 recommends for SHA-1. */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

function hotp(secret: Uint8Array, counter: number, digits: number, algorithm: string): string {
  // 8-byte big-endian counter.
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));

  const digest = createHmac(algorithm, Buffer.from(secret)).update(buf).digest();

  // Dynamic truncation (RFC 4226 §5.4).
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);

  return (binary % 10 ** digits).toString().padStart(digits, '0');
}

export function generateTotp(base32Secret: string, options: TotpOptions = {}): string {
  const { digits, periodSeconds, algorithm } = { ...DEFAULTS, ...options };
  const now = options.timestamp ?? Math.floor(Date.now() / 1000);
  const counter = Math.floor(now / periodSeconds);
  return hotp(base32Decode(base32Secret), counter, digits, algorithm);
}

/**
 * Accepts codes from adjacent time steps to tolerate clock skew.
 * `window = 1` means the previous, current, and next step (±30s by default).
 */
export function verifyTotp(
  base32Secret: string,
  token: string,
  options: TotpOptions & { window?: number } = {},
): boolean {
  const { digits, periodSeconds, algorithm } = { ...DEFAULTS, ...options };
  const window = options.window ?? 1;
  const now = options.timestamp ?? Math.floor(Date.now() / 1000);
  const counter = Math.floor(now / periodSeconds);

  const candidate = token.trim();
  if (!new RegExp(`^\\d{${digits}}$`).test(candidate)) return false;

  const secret = base32Decode(base32Secret);
  let matched = false;
  for (let drift = -window; drift <= window; drift++) {
    const expected = hotp(secret, counter + drift, digits, algorithm);
    // Compare every candidate without short-circuiting, so total work does not
    // depend on which step matched.
    if (constantTimeEquals(expected, candidate)) matched = true;
  }
  return matched;
}

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/** otpauth:// URI for authenticator apps to consume as a QR code. */
export function totpUri(params: {
  secret: string;
  accountName: string;
  issuer: string;
  digits?: number;
  periodSeconds?: number;
}): string {
  const { secret, accountName, issuer } = params;
  const label = encodeURIComponent(`${issuer}:${accountName}`);
  const query = new URLSearchParams({
    secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(params.digits ?? DEFAULTS.digits),
    period: String(params.periodSeconds ?? DEFAULTS.periodSeconds),
  });
  return `otpauth://totp/${label}?${query.toString()}`;
}
