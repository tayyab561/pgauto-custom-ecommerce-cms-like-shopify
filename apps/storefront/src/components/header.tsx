import Link from 'next/link';
import { storefrontNavSchema, type StorefrontNav } from '@pgautohub/shared/browser';
import { apiGet } from '../lib/api';
import { SITE_NAME } from '../lib/site';

async function loadNav(): Promise<StorefrontNav> {
  try {
    return await apiGet('/storefront/nav', storefrontNavSchema, { revalidate: 300 });
  } catch {
    // The header must not take the cart or checkout down with it.
    return { categories: [], collections: [] };
  }
}

export async function Header() {
  const nav = await loadNav();
  return (
    <header className="site-header">
      <div className="bar">
        <Link href="/" className="logo">
          {SITE_NAME}
        </Link>
        <form action="/search" method="get" role="search" className="search">
          <label htmlFor="site-search" className="sr-only">
            Search products
          </label>
          <input
            id="site-search"
            type="search"
            name="q"
            placeholder="Search wheels, wax, SKU…"
            maxLength={100}
          />
        </form>
        <nav aria-label="Account" className="account-links">
          <Link href="/account">Account</Link>
          <Link href="/cart">Cart</Link>
        </nav>
      </div>
      <nav aria-label="Categories" className="categories">
        <ul>
          {nav.categories.map((category) => (
            <li key={category.slug}>
              <Link href={`/categories/${category.slug}`}>{category.name}</Link>
              {category.children.length > 0 && (
                <ul>
                  {category.children.map((child) => (
                    <li key={child.slug}>
                      <Link href={`/categories/${child.slug}`}>{child.name}</Link>
                    </li>
                  ))}
                </ul>
              )}
            </li>
          ))}
          {nav.collections.map((collection) => (
            <li key={collection.slug}>
              <Link href={`/collections/${collection.slug}`}>{collection.title}</Link>
            </li>
          ))}
        </ul>
      </nav>
    </header>
  );
}
