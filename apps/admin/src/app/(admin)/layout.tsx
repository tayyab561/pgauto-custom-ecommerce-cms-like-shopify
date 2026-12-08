'use client';

import { Authenticated } from '@refinedev/core';
import type { ReactNode } from 'react';
import { AdminShell } from '../../components/admin-shell';

export default function AdminLayout({ children }: { children: ReactNode }) {
  return (
    <Authenticated
      key="admin"
      redirectOnFail="/login"
      appendCurrentPathToQuery
      loading={<p className="p-6 text-sm text-muted-foreground">Loading…</p>}
    >
      <AdminShell>{children}</AdminShell>
    </Authenticated>
  );
}
