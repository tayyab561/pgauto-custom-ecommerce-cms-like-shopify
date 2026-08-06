import { describe, expect, it } from 'vitest';
import { base32Decode, base32Encode } from './base32';

// RFC 4648 §10 test vectors.
const VECTORS: Array<[string, string]> = [
  ['', ''],
  ['f', 'MY======'],
  ['fo', 'MZXQ===='],
  ['foo', 'MZXW6==='],
  ['foob', 'MZXW6YQ='],
  ['fooba', 'MZXW6YTB'],
  ['foobar', 'MZXW6YTBOI======'],
];

describe('base32 — RFC 4648 vectors', () => {
  for (const [plain, encoded] of VECTORS) {
    it(`encodes ${JSON.stringify(plain)}`, () => {
      expect(base32Encode(Buffer.from(plain, 'ascii'), true)).toBe(encoded);
    });

    it(`decodes ${JSON.stringify(encoded)}`, () => {
      expect(Buffer.from(base32Decode(encoded)).toString('ascii')).toBe(plain);
    });
  }
});

describe('base32', () => {
  it('omits padding by default — authenticator apps expect unpadded secrets', () => {
    expect(base32Encode(Buffer.from('foobar', 'ascii'))).toBe('MZXW6YTBOI');
  });

  it('round-trips arbitrary bytes', () => {
    const bytes = Uint8Array.from({ length: 40 }, (_, i) => (i * 37) % 256);
    expect(Array.from(base32Decode(base32Encode(bytes)))).toEqual(Array.from(bytes));
  });

  it('rejects characters outside the alphabet', () => {
    expect(() => base32Decode('MZXW6YTB!')).toThrow(/Invalid base32/);
  });

  it('is case-insensitive and ignores whitespace', () => {
    expect(Buffer.from(base32Decode('mzxw 6ytb oi')).toString('ascii')).toBe('foobar');
  });
});
