import { describe, expect, it } from 'vitest';
import { parseCreateAdminArgs } from './create-admin-args';

describe('create-admin arguments', () => {
  it('takes the password from ADMIN_PASSWORD, never from argv', () => {
    expect(
      parseCreateAdminArgs(['owner@example.com'], { ADMIN_PASSWORD: 'long-password-123' }),
    ).toEqual({
      ok: true,
      email: 'owner@example.com',
      role: 'OWNER',
      password: 'long-password-123',
    });
  });

  it('reads stdin when ADMIN_PASSWORD is unset', () => {
    expect(parseCreateAdminArgs(['a@example.com', 'STAFF'], {})).toEqual({
      ok: true,
      email: 'a@example.com',
      role: 'STAFF',
      password: null,
    });
  });

  it('refuses a password passed the old way, without echoing it', () => {
    const result = parseCreateAdminArgs(['a@example.com', 'hunter2-hunter2', 'OWNER'], {});
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain('Never pass the password as an argument');
      expect(result.error).not.toContain('hunter2');
    }
    expect(parseCreateAdminArgs(['a@example.com', 'hunter2-hunter2'], {}).ok).toBe(false);
  });

  it('needs an email', () => {
    expect(parseCreateAdminArgs([], {}).ok).toBe(false);
  });
});
