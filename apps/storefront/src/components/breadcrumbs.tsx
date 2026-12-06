import Link from 'next/link';
import { breadcrumbJsonLd } from '@pgautohub/shared/browser';
import { absoluteUrl } from '../lib/site';
import { JsonLd } from './json-ld';

export interface Crumb {
  name: string;
  /** Site path; the current page has none. */
  path?: string;
}

/** Visible breadcrumbs plus the matching BreadcrumbList JSON-LD, from one list. */
export function Breadcrumbs({ items }: { items: Crumb[] }) {
  const all: Crumb[] = [{ name: 'Home', path: '/' }, ...items];
  return (
    <>
      <nav aria-label="Breadcrumb" className="breadcrumbs">
        <ol>
          {all.map((item, index) => (
            <li key={`${item.name}-${index}`}>
              {item.path && index < all.length - 1 ? (
                <Link href={item.path}>{item.name}</Link>
              ) : (
                <span aria-current="page">{item.name}</span>
              )}
            </li>
          ))}
        </ol>
      </nav>
      <JsonLd
        data={breadcrumbJsonLd(
          all.map((item) => ({
            name: item.name,
            ...(item.path ? { url: absoluteUrl(item.path) } : {}),
          })),
        )}
      />
    </>
  );
}
