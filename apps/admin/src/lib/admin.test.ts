import { describe, expect, it } from 'vitest';
import { ADMIN_APP_NAME, adminPageTitle } from './admin';

describe('adminPageTitle', () => {
  it('prefixes page titles', () => {
    expect(adminPageTitle('Products')).toBe('Products — PG AutoHub Admin');
  });

  it('falls back to the app name', () => {
    expect(adminPageTitle()).toBe(ADMIN_APP_NAME);
  });
});
