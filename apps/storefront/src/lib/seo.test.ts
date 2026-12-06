import { describe, expect, it } from 'vitest';
import { buildMetadata, listingCanonicalPath, truncate } from './seo';

describe('buildMetadata', () => {
  it('sets title, canonical, Open Graph and an indexable robots tag', () => {
    const meta = buildMetadata({
      title: 'Forged wheels',
      description: 'Light.',
      path: '/categories/forged',
    });
    expect(meta.title).toBe('Forged wheels | PG AutoHub');
    expect(meta.alternates?.canonical).toBe('http://localhost:3000/categories/forged');
    expect(meta.openGraph).toMatchObject({ url: 'http://localhost:3000/categories/forged' });
    expect(meta.robots).toEqual({ index: true, follow: true });
  });

  it('marks private pages noindex and falls back to the site description', () => {
    const meta = buildMetadata({ path: '/cart', noindex: true });
    expect(meta.robots).toEqual({ index: false, follow: false });
    expect(meta.description).toMatch(/Wheels/);
  });
});

describe('listingCanonicalPath', () => {
  it('keeps the page number but nothing else', () => {
    expect(listingCanonicalPath('/categories/wheels', 1)).toBe('/categories/wheels');
    expect(listingCanonicalPath('/categories/wheels', 3)).toBe('/categories/wheels?page=3');
  });
});

describe('truncate', () => {
  it('strips tags, collapses space and cuts on a word boundary', () => {
    expect(truncate('<p>Hello   <b>world</b></p>', 50)).toBe('Hello world');
    const cut = truncate('alpha beta gamma delta epsilon', 18);
    expect(cut).toBe('alpha beta gamma…');
    expect(cut.length).toBeLessThanOrEqual(18);
  });
});
