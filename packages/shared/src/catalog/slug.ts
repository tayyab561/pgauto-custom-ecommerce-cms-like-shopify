/**
 * URL handles. These end up in indexed storefront URLs, so the rules are
 * deliberately conservative: lowercase ASCII, digits, single hyphens.
 */

export function slugify(input: string): string {
  return (
    input
      .normalize('NFKD')
      // Strip diacritics so "Räder" becomes "rader" rather than losing the vowel.
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 96)
      .replace(/-+$/g, '')
  );
}

/**
 * Appends -2, -3, ... until the handle is free. The caller supplies the set of
 * taken handles; uniqueness is still enforced by a database constraint, since
 * two concurrent creates could both see the same free handle.
 */
export function uniqueSlug(desired: string, taken: Iterable<string>): string {
  const base = slugify(desired) || 'item';
  const used = new Set(taken);
  if (!used.has(base)) return base;

  for (let suffix = 2; suffix < 10_000; suffix++) {
    const candidate = `${base}-${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
  throw new Error(`Could not find a free slug for "${desired}"`);
}
