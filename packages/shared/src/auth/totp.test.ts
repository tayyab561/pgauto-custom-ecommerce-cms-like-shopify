import { describe, expect, it } from 'vitest';
import { base32Encode } from './base32';
import { generateTotp, generateTotpSecret, totpUri, verifyTotp } from './totp';

/**
 * ADR 0003 justifies implementing TOTP rather than installing it on the
 * grounds that RFC 6238 publishes official test vectors. This file is that
 * justification being kept honest.
 */

// RFC 6238 Appendix B: the SHA-1 seed is the ASCII string "12345678901234567890".
const RFC_SECRET = base32Encode(Buffer.from('12345678901234567890', 'ascii'));

describe('TOTP — RFC 6238 Appendix B vectors', () => {
  const vectors: Array<{ time: number; expected: string }> = [
    { time: 59, expected: '94287082' },
    { time: 1111111109, expected: '07081804' },
    { time: 1111111111, expected: '14050471' },
    { time: 1234567890, expected: '89005924' },
    { time: 2000000000, expected: '69279037' },
    { time: 20000000000, expected: '65353130' },
  ];

  for (const { time, expected } of vectors) {
    it(`produces ${expected} at T=${time}`, () => {
      expect(generateTotp(RFC_SECRET, { timestamp: time, digits: 8, algorithm: 'sha1' })).toBe(
        expected,
      );
    });
  }
});

describe('verifyTotp', () => {
  const secret = generateTotpSecret();

  it('accepts the current code', () => {
    const now = 1_700_000_000;
    const code = generateTotp(secret, { timestamp: now });
    expect(verifyTotp(secret, code, { timestamp: now })).toBe(true);
  });

  it('tolerates one step of clock skew in each direction', () => {
    const now = 1_700_000_000;
    const past = generateTotp(secret, { timestamp: now - 30 });
    const future = generateTotp(secret, { timestamp: now + 30 });
    expect(verifyTotp(secret, past, { timestamp: now })).toBe(true);
    expect(verifyTotp(secret, future, { timestamp: now })).toBe(true);
  });

  it('rejects a code from outside the window', () => {
    const now = 1_700_000_000;
    const stale = generateTotp(secret, { timestamp: now - 300 });
    expect(verifyTotp(secret, stale, { timestamp: now })).toBe(false);
  });

  it('rejects a code from a different secret', () => {
    const now = 1_700_000_000;
    const other = generateTotp(generateTotpSecret(), { timestamp: now });
    // Guard against the 1-in-a-million collision making this flaky.
    const mine = generateTotp(secret, { timestamp: now });
    if (other === mine) return;
    expect(verifyTotp(secret, other, { timestamp: now })).toBe(false);
  });

  it('rejects malformed input without throwing', () => {
    for (const bad of ['', 'abcdef', '12345', '1234567', '   ', '<script>']) {
      expect(verifyTotp(secret, bad)).toBe(false);
    }
  });
});

describe('generateTotpSecret', () => {
  it('returns a 32-character base32 secret', () => {
    const secret = generateTotpSecret();
    expect(secret).toMatch(/^[A-Z2-7]{32}$/);
  });

  it('never repeats', () => {
    const secrets = new Set(Array.from({ length: 50 }, () => generateTotpSecret()));
    expect(secrets.size).toBe(50);
  });
});

describe('totpUri', () => {
  it('builds an otpauth URI an authenticator app can parse', () => {
    const uri = totpUri({ secret: 'ABCD', accountName: 'owner@example.com', issuer: 'PG AutoHub' });
    expect(uri.startsWith('otpauth://totp/PG%20AutoHub%3Aowner%40example.com?')).toBe(true);
    expect(uri).toContain('secret=ABCD');
    expect(uri).toContain('issuer=PG+AutoHub');
    expect(uri).toContain('digits=6');
    expect(uri).toContain('period=30');
  });
});
