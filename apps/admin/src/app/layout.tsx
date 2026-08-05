import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { ADMIN_APP_NAME } from '../lib/admin';

export const metadata: Metadata = {
  title: ADMIN_APP_NAME,
  robots: { index: false, follow: false },
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
