import { format, money } from '@pgautohub/shared/browser';

export function formatMinor(minor: number | null | undefined, currency = 'USD'): string {
  return minor === null || minor === undefined ? '—' : format(money(minor, currency));
}

export function formatPriceRange(
  range: { minMinor: number; maxMinor: number } | null,
  currency = 'USD',
): string {
  if (!range) return '—';
  return range.minMinor === range.maxMinor
    ? formatMinor(range.minMinor, currency)
    : `${formatMinor(range.minMinor, currency)} – ${formatMinor(range.maxMinor, currency)}`;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? '—'
    : date.toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' });
}

export function statusVariant(status: string): 'success' | 'secondary' | 'warning' {
  return status === 'ACTIVE' ? 'success' : status === 'ARCHIVED' ? 'warning' : 'secondary';
}
