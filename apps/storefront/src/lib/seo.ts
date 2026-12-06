import type { Metadata } from 'next';
import { absoluteUrl, pageTitle, SITE_DESCRIPTION, SITE_NAME } from './site';

export interface PageSeo {
  title?: string;
  description?: string | null;
  /** Canonical path without query noise (sort, filters, ?variant=). */
  path: string;
  /** Pages that must never be indexed: cart, checkout, account, order status, search. */
  noindex?: boolean;
  image?: string | null;
}

/** Title, description, canonical, Open Graph and robots for one page. */
export function buildMetadata(seo: PageSeo): Metadata {
  const title = pageTitle(seo.title);
  const description = truncate(seo.description ?? SITE_DESCRIPTION, 160);
  const url = absoluteUrl(seo.path);
  return {
    title,
    description,
    alternates: { canonical: url },
    openGraph: {
      title,
      description,
      url,
      siteName: SITE_NAME,
      type: 'website',
      ...(seo.image ? { images: [{ url: seo.image }] } : {}),
    },
    robots: seo.noindex ? { index: false, follow: false } : { index: true, follow: true },
  };
}

/**
 * A listing's canonical path: page 2+ keeps `?page=` (each page lists
 * different products), while sort and filters are dropped — they reorder or
 * narrow the same set and would otherwise compete as duplicates.
 */
export function listingCanonicalPath(path: string, page: number): string {
  return page > 1 ? `${path}?page=${page}` : path;
}

/** Meta descriptions are plain text, cut on a word boundary. */
export function truncate(text: string, max: number): string {
  const plain = text
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (plain.length <= max) return plain;
  const cut = plain.slice(0, max - 1);
  const space = cut.lastIndexOf(' ');
  return `${(space > max / 2 ? cut.slice(0, space) : cut).trimEnd()}…`;
}
