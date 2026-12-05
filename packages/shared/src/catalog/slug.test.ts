import { describe, expect, it } from 'vitest';
import { slugify, uniqueSlug } from './slug';

describe('slugify', () => {
  it('lowercases and hyphenates words', () => {
    expect(slugify('Forged Wheels Set')).toBe('forged-wheels-set');
  });

  it('strips diacritics rather than dropping the letter', () => {
    // "Räder" (German for wheels) must keep its vowel, not become "rder".
    expect(slugify('Räder')).toBe('rader');
  });

  it('removes characters outside [a-z0-9]', () => {
    expect(slugify('20" Chrome — $499!')).toBe('20-chrome-499');
  });

  it('collapses runs of separators into a single hyphen', () => {
    expect(slugify('a   b___c///d')).toBe('a-b-c-d');
  });

  it('trims leading and trailing hyphens', () => {
    expect(slugify('  --Hello--  ')).toBe('hello');
  });

  it('returns an empty string for input with no usable characters', () => {
    expect(slugify('—/—')).toBe('');
    expect(slugify('')).toBe('');
  });

  it('caps the handle length and leaves no trailing hyphen after the cut', () => {
    const result = slugify('a'.repeat(200));
    expect(result).toHaveLength(96);
    expect(result.endsWith('-')).toBe(false);
  });

  it('does not end in a hyphen when the 96-char cut lands on a separator', () => {
    // 95 'a's then a space then more: the slice at 96 would otherwise keep a '-'.
    const result = slugify(`${'a'.repeat(95)} tail`);
    expect(result.endsWith('-')).toBe(false);
    expect(result.length).toBeLessThanOrEqual(96);
  });
});

describe('uniqueSlug', () => {
  it('returns the base handle when nothing is taken', () => {
    expect(uniqueSlug('Chrome Wheel', [])).toBe('chrome-wheel');
  });

  it('appends -2 when the base is taken', () => {
    expect(uniqueSlug('Chrome Wheel', ['chrome-wheel'])).toBe('chrome-wheel-2');
  });

  it('skips to the next free suffix', () => {
    expect(uniqueSlug('Chrome Wheel', ['chrome-wheel', 'chrome-wheel-2', 'chrome-wheel-3'])).toBe(
      'chrome-wheel-4',
    );
  });

  it('fills a gap left in the middle of the sequence', () => {
    expect(uniqueSlug('Chrome Wheel', ['chrome-wheel', 'chrome-wheel-3'])).toBe('chrome-wheel-2');
  });

  it('falls back to "item" when the desired text has no slug characters', () => {
    expect(uniqueSlug('—', [])).toBe('item');
    expect(uniqueSlug('—', ['item'])).toBe('item-2');
  });

  it('accepts any iterable of taken handles', () => {
    expect(uniqueSlug('Chrome Wheel', new Set(['chrome-wheel']))).toBe('chrome-wheel-2');
  });
});
