import { money, parseDecimalToMinor, toDecimalString } from '@pgautohub/shared/browser';
import type { FieldErrors } from './api';

/**
 * Helpers shared by the admin forms. Inputs are strings (what the browser
 * gives); payloads are what the API's zod schemas accept. Money is typed as
 * dollars and converted with the shared money utils, never through a float.
 */

export type Parsed<T> = { ok: true; value: T } | { ok: false; errors: FieldErrors };

export function moneyInput(minor: number | null | undefined): string {
  return minor === null || minor === undefined ? '' : toDecimalString(money(minor));
}

/** Required money: '' is an error. */
export function readMoney(raw: string, field: string, errors: FieldErrors): number {
  const minor = parseDecimalToMinor(raw);
  if (minor === null) {
    errors[field] = raw.trim()
      ? 'Enter an amount like 199.99 (at most two decimals).'
      : 'Required.';
    return 0;
  }
  return minor;
}

/** Optional money: '' is null. */
export function readOptionalMoney(raw: string, field: string, errors: FieldErrors): number | null {
  if (!raw.trim()) return null;
  return readMoney(raw, field, errors);
}

/** Optional whole number: '' is null. */
export function readOptionalInt(raw: string, field: string, errors: FieldErrors): number | null {
  const value = raw.trim();
  if (!value) return null;
  if (!/^\d+$/.test(value)) {
    errors[field] = 'Enter a whole number.';
    return null;
  }
  const n = Number(value);
  if (!Number.isSafeInteger(n)) {
    errors[field] = 'That number is too large.';
    return null;
  }
  return n;
}

export function readInt(raw: string, field: string, errors: FieldErrors): number {
  const n = readOptionalInt(raw, field, errors);
  if (n === null && !errors[field]) errors[field] = 'Required.';
  return n ?? 0;
}

export function optionalText(raw: string): string | null {
  const value = raw.trim();
  return value ? value : null;
}

/** zod issues keyed by dotted path, first message per field. */
export function zodErrors(
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>,
): FieldErrors {
  const errors: FieldErrors = {};
  for (const issue of issues) {
    const key = issue.path.map(String).join('.') || '_';
    errors[key] ??= issue.message;
  }
  return errors;
}

/** `<input type="datetime-local">` value (local time) for an ISO timestamp. */
export function toLocalDateTimeInput(iso: string | null | undefined): string {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** ISO timestamp for a datetime-local value, read in the browser's time zone. */
export function fromLocalDateTimeInput(
  raw: string,
  field: string,
  errors: FieldErrors,
): string | null {
  if (!raw.trim()) return null;
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) {
    errors[field] = 'Enter a valid date and time.';
    return null;
  }
  return date.toISOString();
}
