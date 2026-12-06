import { ADMIN_ROLES } from '@pgautohub/shared';

export const CREATE_ADMIN_USAGE =
  'Usage: ADMIN_PASSWORD=… node dist/scripts/create-admin.js <email> [role]\n' +
  '   or: node dist/scripts/create-admin.js <email> [role]   (password read from stdin)';

export type CreateAdminArgs =
  { ok: true; email: string; role: string; password: string | null } | { ok: false; error: string };

/**
 * Parses create-admin's arguments (pre-launch pass). The password used to be
 * the second argument, which leaves it in shell history, in `ps` output, and
 * in the recorded command of `docker compose run`. It now comes from
 * ADMIN_PASSWORD or stdin; a second argument that is not a role is refused
 * as a probable password rather than silently used.
 *
 * `password: null` = read it from stdin.
 */
export function parseCreateAdminArgs(
  argv: string[],
  env: Record<string, string | undefined>,
): CreateAdminArgs {
  const [email, role = 'OWNER', ...rest] = argv;
  if (!email) return { ok: false, error: CREATE_ADMIN_USAGE };
  if (rest.length > 0 || !(ADMIN_ROLES as readonly string[]).includes(role)) {
    return {
      ok: false,
      error:
        `"${role.length > 2 ? `${role.slice(0, 2)}…` : role}" is not a role (${ADMIN_ROLES.join(', ')}). ` +
        'Never pass the password as an argument; use ADMIN_PASSWORD or stdin.\n' +
        CREATE_ADMIN_USAGE,
    };
  }
  const password = env.ADMIN_PASSWORD?.length ? env.ADMIN_PASSWORD : null;
  return { ok: true, email, role, password };
}
