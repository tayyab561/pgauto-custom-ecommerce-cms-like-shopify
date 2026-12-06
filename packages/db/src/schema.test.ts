import { afterAll, describe, expect, it } from 'vitest';
import { disconnectTestPrisma, testPrisma } from '../test/client';

/**
 * These tests assert the CLAUDE.md constitution against the REAL schema in
 * Postgres, not against the Prisma file. If a future migration violates a
 * standing rule, the suite fails here.
 */

const prisma = testPrisma();

// Prisma's own bookkeeping table is not ours to govern.
const IGNORED_TABLES = ['_prisma_migrations'];

interface ColumnRow {
  table_name: string;
  column_name: string;
  data_type: string;
  is_nullable: string;
}

async function columns(): Promise<ColumnRow[]> {
  return prisma.$queryRawUnsafe<ColumnRow[]>(
    `SELECT table_name, column_name, data_type, is_nullable
     FROM information_schema.columns
     WHERE table_schema = 'public'
       AND table_name NOT IN (${IGNORED_TABLES.map((t) => `'${t}'`).join(',')})`,
  );
}

async function tableNames(): Promise<string[]> {
  const rows = await prisma.$queryRawUnsafe<{ table_name: string }[]>(
    `SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
       AND table_name NOT IN (${IGNORED_TABLES.map((t) => `'${t}'`).join(',')})`,
  );
  return rows.map((r) => r.table_name).sort();
}

afterAll(async () => {
  await disconnectTestPrisma();
});

describe('schema conventions', () => {
  it('creates every expected table', async () => {
    const tables = await tableNames();
    expect(tables).toEqual(
      [
        'addresses',
        'admin_recovery_codes',
        'admin_users',
        'audit_logs',
        'brands',
        'cart_lines',
        'carts',
        'categories',
        'checkouts',
        'collection_products',
        'collections',
        'customers',
        'customer_tokens',
        'discount_codes',
        'discount_redemptions',
        'email_outbox',
        'feed_runs',
        'import_runs',
        'inventory_items',
        'inventory_ledger_entries',
        'inventory_levels',
        'inventory_reservations',
        'locations',
        'media_assets',
        'media_derivatives',
        'order_lines',
        'orders',
        'payment_disputes',
        'payment_webhook_events',
        'payments',
        'product_categories',
        'product_images',
        'product_option_types',
        'product_option_values',
        'product_tags',
        'products',
        'refunds',
        'shipment_lines',
        'shipments',
        'shipping_rates',
        'store_identity',
        'supplier_mapping_profiles',
        'supplier_products',
        'supplier_sync_runs',
        'suppliers',
        'tags',
        'variant_availability',
        'variant_option_values',
        'variants',
      ].sort(),
    );
  });

  it('gives every table created_at and updated_at — no exceptions', async () => {
    const all = await columns();
    const missing: string[] = [];
    for (const table of await tableNames()) {
      const names = all.filter((c) => c.table_name === table).map((c) => c.column_name);
      if (!names.includes('created_at') || !names.includes('updated_at')) missing.push(table);
    }
    expect(missing).toEqual([]);
  });

  it('uses snake_case for every column', async () => {
    const offenders = (await columns())
      .filter((c) => !/^[a-z][a-z0-9_]*$/.test(c.column_name))
      .map((c) => `${c.table_name}.${c.column_name}`);
    expect(offenders).toEqual([]);
  });
});

describe('money is never a float', () => {
  it('has no floating-point or numeric columns anywhere', async () => {
    const floats = (await columns())
      .filter((c) => ['double precision', 'real', 'numeric', 'money'].includes(c.data_type))
      .map((c) => `${c.table_name}.${c.column_name} (${c.data_type})`);
    expect(floats).toEqual([]);
  });

  it('stores every *_minor column as an integer', async () => {
    const minor = (await columns()).filter((c) => c.column_name.endsWith('_minor'));
    expect(minor.length).toBeGreaterThan(0);
    const nonInteger = minor
      .filter((c) => c.data_type !== 'integer')
      .map((c) => `${c.table_name}.${c.column_name} (${c.data_type})`);
    expect(nonInteger).toEqual([]);
  });

  it('pairs every table holding money with a currency column', async () => {
    const all = await columns();
    const moneyTables = new Set(
      all.filter((c) => c.column_name.endsWith('_minor')).map((c) => c.table_name),
    );
    const withoutCurrency = [...moneyTables].filter(
      (t) => !all.some((c) => c.table_name === t && c.column_name === 'currency'),
    );
    expect(withoutCurrency).toEqual([]);
  });
});

describe('indexing', () => {
  it('indexes every foreign key on its leading column', async () => {
    const fks = await prisma.$queryRawUnsafe<{ table_name: string; column_name: string }[]>(
      `SELECT cl.relname AS table_name, att.attname AS column_name
       FROM pg_constraint con
       JOIN pg_class cl ON cl.oid = con.conrelid
       JOIN pg_namespace ns ON ns.oid = cl.relnamespace
       JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = con.conkey[1]
       WHERE con.contype = 'f' AND ns.nspname = 'public'`,
    );
    const indexLeads = await prisma.$queryRawUnsafe<{ table_name: string; column_name: string }[]>(
      `SELECT cl.relname AS table_name, att.attname AS column_name
       FROM pg_index idx
       JOIN pg_class cl ON cl.oid = idx.indrelid
       JOIN pg_namespace ns ON ns.oid = cl.relnamespace
       JOIN pg_attribute att ON att.attrelid = idx.indrelid AND att.attnum = idx.indkey[0]
       WHERE ns.nspname = 'public'`,
    );

    const indexed = new Set(indexLeads.map((r) => `${r.table_name}.${r.column_name}`));
    expect(fks.length).toBeGreaterThan(20);
    const unindexed = fks
      .map((r) => `${r.table_name}.${r.column_name}`)
      .filter((key) => !indexed.has(key));
    expect(unindexed).toEqual([]);
  });
});

describe('documented design decisions', () => {
  it('computes inventory availability instead of storing it', async () => {
    const names = (await columns())
      .filter((c) => c.table_name === 'inventory_levels')
      .map((c) => c.column_name);
    expect(names).toContain('on_hand');
    expect(names).toContain('reserved');
    // available = on_hand - reserved, computed at read time so it cannot drift.
    expect(names).not.toContain('available');
  });

  it('refuses negative stock and makes the inventory ledger append-only', async () => {
    const checks = await prisma.$queryRawUnsafe<{ conname: string }[]>(
      `SELECT conname FROM pg_constraint WHERE contype = 'c'
         AND conrelid IN ('inventory_levels'::regclass, 'inventory_ledger_entries'::regclass)`,
    );
    expect(checks.map((c) => c.conname)).toEqual(
      expect.arrayContaining([
        'inventory_levels_on_hand_nonnegative',
        'inventory_levels_reserved_nonnegative',
        'inventory_ledger_entries_on_hand_after_nonnegative',
      ]),
    );
    const triggers = await prisma.$queryRawUnsafe<{ tgname: string }[]>(
      `SELECT tgname FROM pg_trigger
       WHERE tgrelid = 'inventory_ledger_entries'::regclass AND NOT tgisinternal`,
    );
    expect(triggers.map((t) => t.tgname).sort()).toEqual([
      'inventory_ledger_no_truncate',
      'inventory_ledger_no_update_or_delete',
      'inventory_ledger_supplier_location',
    ]);
  });

  it('soft-deletes customers and nothing else', async () => {
    const softDeleted = (await columns())
      .filter((c) => c.column_name === 'deleted_at')
      .map((c) => c.table_name);
    expect(softDeleted).toEqual(['customers']);
  });

  it('carries no store_id — tenancy is a v3 retrofit', async () => {
    const tenancy = (await columns())
      .filter((c) => c.column_name === 'store_id')
      .map((c) => c.table_name);
    expect(tenancy).toEqual([]);
  });

  it('lets an unmatched supplier row exist without a variant', async () => {
    const variantId = (await columns()).find(
      (c) => c.table_name === 'supplier_products' && c.column_name === 'variant_id',
    );
    // M4's sync diff must be able to report unmatched supplier rows.
    expect(variantId?.is_nullable).toBe('YES');
  });

  it('enforces order idempotency and supplier SKU uniqueness', async () => {
    const uniques = await prisma.$queryRawUnsafe<{ table_name: string; cols: string }[]>(
      `SELECT cl.relname AS table_name,
              string_agg(att.attname, ',' ORDER BY att.attname) AS cols
       FROM pg_index idx
       JOIN pg_class cl ON cl.oid = idx.indrelid
       JOIN pg_namespace ns ON ns.oid = cl.relnamespace
       JOIN pg_attribute att ON att.attrelid = idx.indrelid AND att.attnum = ANY(idx.indkey)
       WHERE ns.nspname = 'public' AND idx.indisunique
       GROUP BY cl.relname, idx.indexrelid`,
    );
    const has = (table: string, cols: string): boolean =>
      uniques.some((u) => u.table_name === table && u.cols === cols);

    expect(has('orders', 'idempotency_key')).toBe(true);
    expect(has('supplier_products', 'supplier_id,supplier_sku')).toBe(true);
    expect(has('inventory_levels', 'inventory_item_id,location_id')).toBe(true);
    expect(has('variants', 'sku')).toBe(true);
  });
});
