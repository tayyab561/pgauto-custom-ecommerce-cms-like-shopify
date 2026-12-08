import type { Metadata } from 'next';
import { headers } from 'next/headers';
import type { ReactNode } from 'react';
import { ADMIN_APP_NAME } from '../lib/admin';
import { AdminProviders } from '../components/admin-providers';
import './globals.css';

export const metadata: Metadata = {
  title: ADMIN_APP_NAME,
  robots: { index: false, follow: false },
};

export default async function RootLayout({ children }: { children: ReactNode }) {
  // Reading the request makes every page render per request, which is what
  // lets Next.js stamp the CSP nonce (middleware.ts) on its scripts.
  await headers();
  // The storefront's origin, for the search preview and "view on store" links.
  // Read per request (not NEXT_PUBLIC_*) so one image serves every store.
  const storefrontUrl = originOf(process.env.STOREFRONT_URL ?? process.env.SITE_URL);
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">
        <AdminProviders storefrontUrl={storefrontUrl}>{children}</AdminProviders>
      </body>
    </html>
  );
}

function originOf(raw: string | undefined): string {
  try {
    return raw ? new URL(raw).origin : '';
  } catch {
    return '';
  }
}
