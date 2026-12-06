/**
 * The `Idempotency-Key` for placing an order from one checkout. Kept in
 * sessionStorage per checkout, so a double click, a retry after a network
 * error or a reload sends the same key — and the API answers with the same
 * order instead of refusing a second one.
 */
export interface KeyStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function orderKeyFor(
  checkoutId: string,
  store: KeyStore,
  random: () => string = () => crypto.randomUUID(),
): string {
  const slot = `pgah:order-key:${checkoutId}`;
  const existing = store.getItem(slot);
  if (existing && /^[A-Za-z0-9_-]{16,100}$/.test(existing)) return existing;
  const key = random().replace(/[^A-Za-z0-9_-]/g, '');
  store.setItem(slot, key);
  return key;
}
