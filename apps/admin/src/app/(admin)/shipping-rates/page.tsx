'use client';

import { CanAccess, useCan, useList } from '@refinedev/core';
import Link from 'next/link';
import { Plus } from 'lucide-react';
import { NotAllowed, PageHeader } from '../../../components/admin-shell';
import { Alert } from '../../../components/ui/alert';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { Card } from '../../../components/ui/card';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../../components/ui/table';
import { formatMinor } from '../../../lib/format';
import { describeRateRule, type ShippingRateRecord } from '../../../lib/shipping-rate-form';

function RateList() {
  const { result, query } = useList<ShippingRateRecord>({
    resource: 'shipping-rates',
    pagination: { mode: 'off' },
  });
  const rates = result.data;
  const activeCount = rates.filter((r) => r.isActive).length;

  return (
    <>
      <PageHeader
        title="Shipping rates"
        description="Rates offered at checkout. Shoppers see every active rate their cart qualifies for."
        actions={
          <CanAccess resource="shipping-rates" action="create">
            <Button asChild>
              <Link href="/shipping-rates/new">
                <Plus className="h-4 w-4" aria-hidden />
                New rate
              </Link>
            </Button>
          </CanAccess>
        }
      />
      {query.isError ? (
        <Alert variant="destructive">
          {query.error?.message ?? 'Could not load shipping rates.'}
        </Alert>
      ) : null}
      {!query.isLoading && activeCount === 0 ? (
        <Alert variant="destructive" className="mb-4">
          No active shipping rate: shoppers cannot check out until you add one.
        </Alert>
      ) : null}
      <Card>
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Price</TableHead>
              <TableHead>When</TableHead>
              <TableHead>Position</TableHead>
              <TableHead>Status</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {rates.map((rate) => (
              <TableRow key={rate.id}>
                <TableCell>
                  <Link href={`/shipping-rates/${rate.id}`} className="font-medium hover:underline">
                    {rate.name}
                  </Link>
                </TableCell>
                <TableCell>{formatMinor(rate.amountMinor, rate.currency)}</TableCell>
                <TableCell className="text-muted-foreground">
                  {describeRateRule(rate, (m) => formatMinor(m, rate.currency))}
                </TableCell>
                <TableCell>{rate.position}</TableCell>
                <TableCell>
                  <Badge variant={rate.isActive ? 'success' : 'secondary'}>
                    {rate.isActive ? 'Active' : 'Off'}
                  </Badge>
                </TableCell>
              </TableRow>
            ))}
            {!query.isLoading && rates.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="py-8 text-center text-muted-foreground">
                  No shipping rates yet.
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
      </Card>
    </>
  );
}

export default function ShippingRatesPage() {
  const { data: access } = useCan({ resource: 'shipping-rates', action: 'list' });
  if (access && !access.can) return <NotAllowed />;
  return <RateList />;
}
