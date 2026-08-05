import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { SITE_NAME } from '../lib/site';

export const metadata: Metadata = {
  title: SITE_NAME,
  description: 'Wheels and car care, shipped fast.',
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
