'use client';

import { CanAccess, useCan } from '@refinedev/core';
import { useTable } from '@refinedev/react-table';
import { flexRender, type ColumnDef } from '@tanstack/react-table';
import Link from 'next/link';
import { useEffect, useMemo, useState } from 'react';
import { ArrowDown, ArrowUp, Plus } from 'lucide-react';
import { NotAllowed, PageHeader } from '../../../components/admin-shell';
import { Alert } from '../../../components/ui/alert';
import { Badge } from '../../../components/ui/badge';
import { Button } from '../../../components/ui/button';
import { Card } from '../../../components/ui/card';
import { Input, Select } from '../../../components/ui/input';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '../../../components/ui/table';
import { formatDateTime, formatPriceRange, statusVariant } from '../../../lib/format';

interface ProductRow {
  id: string;
  title: string;
  handle: string;
  status: string;
  brand: { id: string; name: string } | null;
  productType: string | null;
  vendor: string | null;
  /** Units available across locations; null when the role can't read inventory. */
  availableUnits: number | null;
  thumbnailUrl: string | null;
  updatedAt: string;
  variantCount: number;
  priceRangeMinor: { minMinor: number; maxMinor: number } | null;
  currency: string;
}

const SORTABLE = new Set(['title', 'updatedAt']);

function ProductList() {
  const columns = useMemo<ColumnDef<ProductRow>[]>(
    () => [
      {
        id: 'title',
        accessorKey: 'title',
        header: 'Product',
        cell: ({ row }) => (
          <div className="flex items-center gap-3">
            <div className="h-10 w-10 shrink-0 overflow-hidden rounded border border-border bg-muted">
              {row.original.thumbnailUrl ? (
                <img
                  src={row.original.thumbnailUrl}
                  alt=""
                  className="h-full w-full object-cover"
                />
              ) : null}
            </div>
            <div>
              <Link href={`/products/${row.original.id}`} className="font-medium hover:underline">
                {row.original.title}
              </Link>
              <div className="text-xs text-muted-foreground">/{row.original.handle}</div>
            </div>
          </div>
        ),
      },
      {
        id: 'status',
        accessorKey: 'status',
        header: 'Status',
        enableSorting: false,
        cell: ({ getValue }) => (
          <Badge variant={statusVariant(String(getValue()))}>{String(getValue())}</Badge>
        ),
      },
      {
        id: 'inventory',
        header: 'Inventory',
        enableSorting: false,
        cell: ({ row }) => {
          const { availableUnits, variantCount } = row.original;
          const variants = `${variantCount} variant${variantCount === 1 ? '' : 's'}`;
          if (availableUnits === null) return variants;
          return (
            <span className={availableUnits === 0 ? 'text-destructive' : undefined}>
              {availableUnits} available
              {variantCount > 1 ? (
                <span className="text-muted-foreground"> for {variants}</span>
              ) : null}
            </span>
          );
        },
      },
      {
        id: 'type',
        header: 'Type',
        enableSorting: false,
        cell: ({ row }) => row.original.productType ?? '—',
      },
      {
        id: 'vendor',
        header: 'Vendor',
        enableSorting: false,
        cell: ({ row }) => row.original.vendor ?? '—',
      },
      {
        id: 'brand',
        header: 'Brand',
        enableSorting: false,
        cell: ({ row }) => row.original.brand?.name ?? '—',
      },
      {
        id: 'price',
        header: 'Price',
        enableSorting: false,
        cell: ({ row }) => formatPriceRange(row.original.priceRangeMinor, row.original.currency),
      },
      {
        id: 'updatedAt',
        accessorKey: 'updatedAt',
        header: 'Updated',
        cell: ({ getValue }) => formatDateTime(String(getValue())),
      },
    ],
    [],
  );

  const {
    reactTable: { getHeaderGroups, getRowModel },
    refineCore: {
      tableQuery,
      currentPage,
      setCurrentPage,
      pageCount,
      setFilters,
      filters,
      sorters,
      setSorters,
      result,
    },
  } = useTable<ProductRow>({
    columns,
    refineCoreProps: {
      resource: 'products',
      pagination: { pageSize: 25 },
      sorters: { initial: [{ field: 'updatedAt', order: 'desc' }] },
      filters: { mode: 'server' },
      syncWithLocation: true,
    },
  });

  const currentSearch = String(
    filters.find((f) => 'field' in f && f.field === 'search')?.value ?? '',
  );
  const currentStatus = String(
    filters.find((f) => 'field' in f && f.field === 'status')?.value ?? '',
  );
  const [search, setSearch] = useState(currentSearch);

  // Debounced search: one request after typing stops, not one per key.
  useEffect(() => {
    if (search === currentSearch) return;
    const timer = setTimeout(() => {
      setFilters(
        [{ field: 'search', operator: 'contains', value: search.trim() || undefined }],
        'merge',
      );
    }, 300);
    return () => clearTimeout(timer);
  }, [search, currentSearch, setFilters]);

  const sort = sorters[0];
  function toggleSort(field: string) {
    if (!SORTABLE.has(field)) return;
    const order = sort?.field === field && sort.order === 'asc' ? 'desc' : 'asc';
    setSorters([{ field, order }]);
  }

  return (
    <>
      <PageHeader
        title="Products"
        description={result.total !== undefined ? `${result.total} products` : undefined}
        actions={
          <CanAccess resource="products" action="create">
            <Button asChild>
              <Link href="/products/new">
                <Plus className="h-4 w-4" aria-hidden />
                New product
              </Link>
            </Button>
          </CanAccess>
        }
      />
      <Card>
        <div className="flex flex-wrap gap-2 border-b border-border p-3">
          <Input
            aria-label="Search title, handle or SKU"
            placeholder="Search title, handle or SKU"
            className="max-w-xs"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <Select
            aria-label="Status"
            className="w-40"
            value={currentStatus}
            onChange={(e) =>
              setFilters(
                [{ field: 'status', operator: 'eq', value: e.target.value || undefined }],
                'merge',
              )
            }
          >
            <option value="">All statuses</option>
            <option value="DRAFT">Draft</option>
            <option value="ACTIVE">Active</option>
            <option value="ARCHIVED">Archived</option>
          </Select>
        </div>
        {tableQuery.isError ? (
          <div className="p-3">
            <Alert variant="destructive">
              {tableQuery.error?.message ?? 'Could not load products.'}
            </Alert>
          </div>
        ) : null}
        <Table>
          <TableHeader>
            {getHeaderGroups().map((group) => (
              <TableRow key={group.id}>
                {group.headers.map((header) => {
                  const sortable = SORTABLE.has(header.column.id);
                  const active = sort?.field === header.column.id ? sort.order : null;
                  return (
                    <TableHead
                      key={header.id}
                      aria-sort={
                        active ? (active === 'asc' ? 'ascending' : 'descending') : undefined
                      }
                    >
                      {sortable ? (
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 uppercase"
                          onClick={() => toggleSort(header.column.id)}
                        >
                          {flexRender(header.column.columnDef.header, header.getContext())}
                          {active === 'asc' ? <ArrowUp className="h-3 w-3" aria-hidden /> : null}
                          {active === 'desc' ? <ArrowDown className="h-3 w-3" aria-hidden /> : null}
                        </button>
                      ) : (
                        flexRender(header.column.columnDef.header, header.getContext())
                      )}
                    </TableHead>
                  );
                })}
              </TableRow>
            ))}
          </TableHeader>
          <TableBody>
            {getRowModel().rows.map((row) => (
              <TableRow key={row.id}>
                {row.getVisibleCells().map((cell) => (
                  <TableCell key={cell.id}>
                    {flexRender(cell.column.columnDef.cell, cell.getContext())}
                  </TableCell>
                ))}
              </TableRow>
            ))}
            {!tableQuery.isLoading && getRowModel().rows.length === 0 ? (
              <TableRow>
                <TableCell
                  colSpan={columns.length}
                  className="py-8 text-center text-muted-foreground"
                >
                  No products match.
                </TableCell>
              </TableRow>
            ) : null}
          </TableBody>
        </Table>
        <div className="flex items-center justify-between border-t border-border p-3 text-sm">
          <span className="text-muted-foreground">
            Page {currentPage} of {Math.max(1, pageCount)}
          </span>
          <div className="flex gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={currentPage <= 1}
              onClick={() => setCurrentPage(currentPage - 1)}
            >
              Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={currentPage >= pageCount}
              onClick={() => setCurrentPage(currentPage + 1)}
            >
              Next
            </Button>
          </div>
        </div>
      </Card>
    </>
  );
}

export default function ProductsPage() {
  const { data: access } = useCan({ resource: 'products', action: 'list' });
  if (access && !access.can) return <NotAllowed />;
  return <ProductList />;
}
