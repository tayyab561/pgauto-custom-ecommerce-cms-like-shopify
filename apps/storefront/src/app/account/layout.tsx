import type { Metadata } from 'next';
import type { ReactNode } from 'react';

// Account pages are personal: never indexed, never sent onward as a Referer.
export const metadata: Metadata = {
  robots: { index: false, follow: false },
  referrer: 'no-referrer',
};

export default function AccountLayout({ children }: { children: ReactNode }) {
  return <section className="narrow">{children}</section>;
}
