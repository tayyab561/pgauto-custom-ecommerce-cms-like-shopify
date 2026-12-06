import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { connection } from 'next/server';
import { Header } from '../components/header';
import { SITE_DESCRIPTION, SITE_NAME, siteUrl } from '../lib/site';
import './globals.css';

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl()),
  title: SITE_NAME,
  description: SITE_DESCRIPTION,
};

/**
 * Every page renders per request (pre-launch pass). The CSP nonce
 * (middleware.ts) is new on every request, and Next.js can stamp it only on
 * pages it renders then: a page prerendered at build would carry scripts
 * without it, which the CSP blocks. Data caching (`revalidate` on fetches)
 * still applies. It also means per-store settings (SITE_URL, the Stripe
 * publishable key) are read when the page renders, so one storefront image
 * serves every store (ADR 0004).
 */
export default async function RootLayout({ children }: { children: ReactNode }) {
  await connection();
  return (
    <html lang="en">
      <body>
        <Header />
        <main className="page">{children}</main>
        <footer className="site-footer">
          <p>
            © {SITE_NAME}. Wheels ship from our Florida and Texas partners.{' '}
            <Link href="/search">All products</Link>
          </p>
        </footer>
      </body>
    </html>
  );
}
