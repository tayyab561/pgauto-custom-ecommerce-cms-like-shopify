import { describe, expect, it } from 'vitest';
import { pageTitle, SITE_NAME } from './site';

describe('pageTitle', () => {
  it('appends the site name to page titles', () => {
    expect(pageTitle('Wheels')).toBe('Wheels | PG AutoHub');
  });

  it('falls back to the bare site name', () => {
    expect(pageTitle()).toBe(SITE_NAME);
  });
});
