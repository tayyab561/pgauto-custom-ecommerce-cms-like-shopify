'use client';

import { Refine } from '@refinedev/core';
import routerProvider from '@refinedev/nextjs-router';
import { createContext, useContext, useState, type ReactNode } from 'react';
import { createAuthProvider } from '../lib/auth-provider';
import { createDataProvider } from '../lib/data-provider';

const RESOURCES = [
  {
    name: 'products',
    list: '/products',
    create: '/products/new',
    edit: '/products/:id',
    meta: { label: 'Products' },
  },
  {
    name: 'shipping-rates',
    list: '/shipping-rates',
    create: '/shipping-rates/new',
    edit: '/shipping-rates/:id',
    meta: { label: 'Shipping rates' },
  },
];

const StorefrontUrl = createContext('');

/** The storefront's origin ('' when not configured). */
export function useStorefrontUrl(): string {
  return useContext(StorefrontUrl);
}

export function AdminProviders({
  children,
  storefrontUrl = '',
}: {
  children: ReactNode;
  storefrontUrl?: string;
}) {
  // One provider set per browser tab (it caches the signed-in identity).
  const [providers] = useState(() => ({
    ...createAuthProvider(),
    dataProvider: createDataProvider(),
  }));
  return (
    <Refine
      routerProvider={routerProvider}
      dataProvider={providers.dataProvider}
      authProvider={providers.authProvider}
      accessControlProvider={providers.accessControlProvider}
      resources={RESOURCES}
      options={{
        // Refine phones home by default; an admin for a private store does not.
        disableTelemetry: true,
        syncWithLocation: true,
        warnWhenUnsavedChanges: true,
        reactQuery: {
          clientConfig: { defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: false } } },
        },
      }}
    >
      <StorefrontUrl.Provider value={storefrontUrl}>{children}</StorefrontUrl.Provider>
    </Refine>
  );
}
