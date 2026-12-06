import { afterEach, describe, expect, it } from 'vitest';
import { absoluteUrl, pageTitle, SITE_NAME, siteUrl } from './site';

afterEach(() => {
  delete process.env.NEXT_PUBLIC_SITE_URL;
  delete process.env.SITE_URL;
});

describe('pageTitle', () => {
  it('appends the site name to page titles', () => {
    expect(pageTitle('Wheels')).toBe('Wheels | PG AutoHub');
  });

  it('falls back to the bare site name', () => {
    expect(pageTitle()).toBe(SITE_NAME);
  });

  it('does not add the site name twice when an SEO title already ends with it', () => {
    // Titles imported from Shopify already carry the suffix.
    expect(pageTitle('Velocity Forged Vortex 100 | PG AutoHub')).toBe(
      'Velocity Forged Vortex 100 | PG AutoHub',
    );
    expect(pageTitle('Velocity Forged Vortex 100 – pg autohub ')).toBe(
      'Velocity Forged Vortex 100 – pg autohub',
    );
    expect(pageTitle('PG AutoHub')).toBe('PG AutoHub');
  });

  it('still appends the site name when it only appears mid-title', () => {
    expect(pageTitle('PG AutoHub gift card')).toBe('PG AutoHub gift card | PG AutoHub');
  });
});

describe('siteUrl / absoluteUrl', () => {
  it('builds absolute URLs from the configured origin, without double slashes', () => {
    process.env.NEXT_PUBLIC_SITE_URL = 'https://pgautohub.com/';
    expect(siteUrl()).toBe('https://pgautohub.com');
    expect(absoluteUrl('/products/apex')).toBe('https://pgautohub.com/products/apex');
    expect(absoluteUrl('cart')).toBe('https://pgautohub.com/cart');
  });

  it('prefers the run-time SITE_URL, so one image serves every store (ADR 0004)', () => {
    process.env.NEXT_PUBLIC_SITE_URL = 'https://build-time.example.com';
    process.env.SITE_URL = 'https://pets.example.com/';
    expect(siteUrl()).toBe('https://pets.example.com');
  });
});
