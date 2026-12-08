'use client';

import { CanAccess, useGetIdentity, useLogout } from '@refinedev/core';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { LogOut, Package, Truck } from 'lucide-react';
import { ADMIN_APP_NAME } from '../lib/admin';
import type { AdminIdentity } from '../lib/auth-provider';
import { cn } from '../lib/utils';
import { Button } from './ui/button';

const NAV = [
  { href: '/products', label: 'Products', resource: 'products', icon: Package },
  { href: '/shipping-rates', label: 'Shipping rates', resource: 'shipping-rates', icon: Truck },
];

export function AdminShell({ children }: { children: ReactNode }) {
  const pathname = usePathname();
  const { data: user } = useGetIdentity<AdminIdentity>();
  const { mutate: logout, isPending } = useLogout();

  return (
    <div className="flex min-h-screen">
      <aside className="flex w-56 shrink-0 flex-col border-r border-border bg-background">
        <div className="border-b border-border px-4 py-3 text-sm font-semibold">
          {ADMIN_APP_NAME}
        </div>
        <nav className="flex flex-1 flex-col gap-1 p-2" aria-label="Main">
          {NAV.map(({ href, label, resource, icon: Icon }) => (
            <CanAccess key={href} resource={resource} action="list">
              <Link
                href={href}
                className={cn(
                  'flex items-center gap-2 rounded-md px-3 py-2 text-sm hover:bg-muted',
                  pathname.startsWith(href) && 'bg-muted font-medium',
                )}
              >
                <Icon className="h-4 w-4" aria-hidden />
                {label}
              </Link>
            </CanAccess>
          ))}
        </nav>
        <div className="border-t border-border p-3 text-xs text-muted-foreground">
          {user ? (
            <p className="mb-2 truncate" title={user.email}>
              {user.email}
              <br />
              <span className="font-medium text-foreground">{user.role}</span>
            </p>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            className="w-full"
            disabled={isPending}
            onClick={() => logout()}
          >
            <LogOut className="h-3.5 w-3.5" aria-hidden />
            Sign out
          </Button>
        </div>
      </aside>
      <main className="min-w-0 flex-1 p-6">{children}</main>
    </div>
  );
}

/** Page heading with optional actions on the right. */
export function PageHeader({
  title,
  description,
  actions,
}: {
  title: string;
  description?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-4 flex flex-wrap items-end justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold">{title}</h1>
        {description ? <p className="text-sm text-muted-foreground">{description}</p> : null}
      </div>
      {actions ? <div className="flex gap-2">{actions}</div> : null}
    </div>
  );
}

/** Shown in place of a screen the signed-in role can't use (the API would refuse it too). */
export function NotAllowed() {
  return (
    <div className="rounded-md border border-border bg-background p-6 text-sm text-muted-foreground">
      Your role does not have access to this page.
    </div>
  );
}
