import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { Header } from '../components/header';
import { SITE_DESCRIPTION, SITE_NAME, siteUrl } from '../lib/site';
import './globals.css';

export const metadata: Metadata = {
  metadataBase: new URL(siteUrl()),
  title: SITE_NAME,
  description: SITE_DESCRIPTION,
};

export default function RootLayout({ children }: { children: ReactNode }) {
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
