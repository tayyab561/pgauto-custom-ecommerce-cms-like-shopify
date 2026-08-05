export const ADMIN_APP_NAME = 'PG AutoHub Admin';

export function adminPageTitle(title?: string): string {
  return title ? `${title} — ${ADMIN_APP_NAME}` : ADMIN_APP_NAME;
}
