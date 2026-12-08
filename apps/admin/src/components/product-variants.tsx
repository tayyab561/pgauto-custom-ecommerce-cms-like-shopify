'use client';

import { useCan } from '@refinedev/core';
import { ChevronDown, ChevronRight, Plus, Trash2 } from 'lucide-react';
import { Fragment, useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import { ApiError, apiFetch, type FieldErrors } from '../lib/api';
import { formatMinor } from '../lib/format';
import {
  emptyVariantFields,
  quickFieldsOf,
  toAddVariantPayload,
  toQuickVariantPayload,
  toVariantUpdatePayload,
  variantToFields,
  type ProductRecord,
  type QuickVariantFields,
  type VariantFields,
  type VariantRecord,
} from '../lib/product-form';
import { Field, fieldProps } from './field';
import { ProductOptions } from './product-options';
import { VariantFieldsForm } from './variant-fields';
import { Alert } from './ui/alert';
import { Button } from './ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Input } from './ui/input';

interface Level {
  id: string;
  variantId: string;
  location: { id: string; code: string };
  onHand: number;
  reserved: number;
  available: number;
}

interface Location {
  id: string;
  code: string;
  name: string;
  supplier: { id: string; name: string } | null;
}

type Notice = { kind: 'success' | 'destructive'; text: string } | null;

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ApiError ? error.message : fallback;
}

function label(variant: VariantRecord): string {
  return variant.options.length ? variant.options.join(' / ') : 'Default';
}

/** Stock levels for every variant of the product, plus the active locations. */
function useProductStock(productId: string, enabled: boolean) {
  const [levels, setLevels] = useState<Level[] | null>(null);
  const [locations, setLocations] = useState<Location[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!enabled) return;
    try {
      const all: Level[] = [];
      // 100 levels a page (the API's cap); a product rarely needs a second.
      for (let page = 1; page <= 20; page += 1) {
        const body = await apiFetch<{ items: Level[]; total: number }>('/inventory/levels', {
          query: { productId, perPage: 100, page },
        });
        all.push(...body.items);
        if (all.length >= body.total || body.items.length === 0) break;
      }
      const locs = await apiFetch<{ items: Location[] }>('/inventory/locations');
      setLevels(all);
      setLocations(locs.items);
      setError(null);
    } catch (e) {
      setError(messageOf(e, 'Could not load stock.'));
    }
  }, [productId, enabled]);

  useEffect(() => {
    void load();
  }, [load]);

  return { levels, locations, error, reload: load };
}

/**
 * Options and variants of an existing product, Shopify-style: a table with
 * SKU and prices edited inline (one save for all changed rows), stock per
 * location, a panel per variant with every field, its image and stock
 * adjustments, and adding or deleting variants.
 */
export function ProductVariants({
  product,
  canWrite,
  onChanged,
}: {
  product: ProductRecord;
  canWrite: boolean;
  onChanged: () => void;
}) {
  const { data: inventoryRead } = useCan({ resource: 'inventory', action: 'list' });
  const { data: inventoryWrite } = useCan({ resource: 'inventory', action: 'edit' });
  const canReadStock = inventoryRead?.can === true;
  const stock = useProductStock(product.id, canReadStock);

  const [rows, setRows] = useState<Record<string, QuickVariantFields>>({});
  const [rowErrors, setRowErrors] = useState<Record<string, FieldErrors>>({});
  const [expanded, setExpanded] = useState<string | null>(null);
  const [filter, setFilter] = useState('');
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<Notice>(null);
  const [adding, setAdding] = useState(false);

  useEffect(() => {
    setRows(Object.fromEntries(product.variants.map((v) => [v.id, quickFieldsOf(v)])));
    setRowErrors({});
  }, [product.variants]);

  const byVariant = useMemo(() => {
    const map = new Map<string, Level[]>();
    for (const level of stock.levels ?? [])
      map.set(level.variantId, [...(map.get(level.variantId) ?? []), level]);
    return map;
  }, [stock.levels]);

  const changed = product.variants.filter((v) => {
    const row = rows[v.id];
    const was = quickFieldsOf(v);
    return (
      row && (row.sku !== was.sku || row.price !== was.price || row.compareAt !== was.compareAt)
    );
  });

  const needle = filter.trim().toLowerCase();
  const shown = needle
    ? product.variants.filter((v) =>
        `${v.sku} ${v.options.join(' ')}`.toLowerCase().includes(needle),
      )
    : product.variants;

  async function saveRows() {
    setNotice(null);
    const errors: Record<string, FieldErrors> = {};
    const payloads = changed.map((v) => ({
      variant: v,
      parsed: toQuickVariantPayload(rows[v.id]!),
    }));
    for (const { variant, parsed } of payloads) if (!parsed.ok) errors[variant.id] = parsed.errors;
    if (Object.keys(errors).length) {
      setRowErrors(errors);
      setNotice({ kind: 'destructive', text: 'Fix the highlighted variants.' });
      return;
    }
    setSaving(true);
    let saved = 0;
    for (const { variant, parsed } of payloads) {
      if (!parsed.ok) continue;
      try {
        await apiFetch(`/variants/${encodeURIComponent(variant.id)}`, {
          method: 'PATCH',
          body: parsed.value,
        });
        saved += 1;
      } catch (e) {
        errors[variant.id] =
          e instanceof ApiError && Object.keys(e.errors).length
            ? e.errors
            : { _: messageOf(e, 'Not saved.') };
      }
    }
    setSaving(false);
    setRowErrors(errors);
    setNotice(
      Object.keys(errors).length
        ? {
            kind: 'destructive',
            text: `Saved ${saved} of ${payloads.length}. The others are marked.`,
          }
        : { kind: 'success', text: `Saved ${saved} variant${saved === 1 ? '' : 's'}.` },
    );
    onChanged();
  }

  async function remove(variant: VariantRecord) {
    if (
      !window.confirm(`Delete variant ${variant.sku} (${label(variant)})? This cannot be undone.`)
    )
      return;
    setNotice(null);
    try {
      await apiFetch(`/variants/${encodeURIComponent(variant.id)}`, { method: 'DELETE' });
      setNotice({ kind: 'success', text: `Deleted ${variant.sku}.` });
      onChanged();
    } catch (e) {
      setNotice({ kind: 'destructive', text: messageOf(e, 'Could not delete the variant.') });
    }
  }

  const setRow = (id: string, key: keyof QuickVariantFields, value: string) =>
    setRows({ ...rows, [id]: { ...rows[id]!, [key]: value } });
  const imageOf = (variant: VariantRecord) =>
    product.images.find((i) => i.mediaAssetId === variant.imageMediaAssetId) ?? null;
  const canAdd = canWrite && product.optionTypes.length > 0;
  const columns = 6 + (canReadStock ? 1 : 0) + (canWrite ? 1 : 0);

  return (
    <Card>
      <CardHeader>
        <CardTitle>Variants</CardTitle>
        <CardDescription>
          Prices are per unit (one wheel).{' '}
          {canReadStock ? 'Available = on hand minus held for checkouts.' : ''}
        </CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        <ProductOptions product={product} canWrite={canWrite} onChanged={onChanged} />

        {notice ? <Alert variant={notice.kind}>{notice.text}</Alert> : null}
        {stock.error ? <Alert variant="destructive">{stock.error}</Alert> : null}

        <div className="flex flex-wrap items-center gap-2">
          {product.variants.length > 8 ? (
            <Input
              aria-label="Filter variants"
              placeholder="Filter by SKU or option"
              className="w-64"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          ) : null}
          <span className="text-sm text-muted-foreground">
            {product.variants.length} variant{product.variants.length === 1 ? '' : 's'}
          </span>
          {canWrite && changed.length > 0 ? (
            <div className="ml-auto flex gap-2">
              <Button
                variant="ghost"
                size="sm"
                disabled={saving}
                onClick={() => {
                  setRows(
                    Object.fromEntries(product.variants.map((v) => [v.id, quickFieldsOf(v)])),
                  );
                  setRowErrors({});
                }}
              >
                Discard
              </Button>
              <Button size="sm" disabled={saving} onClick={saveRows}>
                {saving
                  ? 'Saving…'
                  : `Save ${changed.length} change${changed.length === 1 ? '' : 's'}`}
              </Button>
            </div>
          ) : null}
        </div>

        <div className="overflow-x-auto rounded-md border border-border">
          <table className="w-full text-sm">
            <thead className="bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th className="w-8 p-2" />
                <th className="w-12 p-2">Image</th>
                <th className="p-2">Variant</th>
                <th className="p-2">SKU</th>
                <th className="p-2">Price</th>
                <th className="p-2">Compare-at</th>
                {canReadStock ? <th className="p-2 text-right">Available</th> : null}
                {canWrite ? <th className="w-10 p-2" /> : null}
              </tr>
            </thead>
            <tbody>
              {shown.map((variant) => {
                const row = rows[variant.id] ?? quickFieldsOf(variant);
                const errs = rowErrors[variant.id] ?? {};
                const image = imageOf(variant);
                const levels = byVariant.get(variant.id) ?? [];
                const open = expanded === variant.id;
                return (
                  <Fragment key={variant.id}>
                    <tr className="border-t border-border align-top">
                      <td className="p-2">
                        <Button
                          size="icon"
                          variant="ghost"
                          className="h-7 w-7"
                          aria-expanded={open}
                          aria-label={`${open ? 'Close' : 'Open'} details for ${variant.sku}`}
                          onClick={() => setExpanded(open ? null : variant.id)}
                        >
                          {open ? (
                            <ChevronDown className="h-4 w-4" />
                          ) : (
                            <ChevronRight className="h-4 w-4" />
                          )}
                        </Button>
                      </td>
                      <td className="p-2">
                        <div className="h-9 w-9 overflow-hidden rounded bg-muted">
                          {image?.thumbnailUrl ? (
                            <img
                              src={image.thumbnailUrl}
                              alt=""
                              className="h-full w-full object-cover"
                            />
                          ) : null}
                        </div>
                      </td>
                      <td className="p-2 pt-3.5">{label(variant)}</td>
                      <td className="p-2">
                        <Input
                          aria-label={`SKU for ${label(variant)}`}
                          aria-invalid={errs.sku ? true : undefined}
                          className="h-8 min-w-32 font-mono text-xs"
                          disabled={!canWrite || saving}
                          value={row.sku}
                          onChange={(e) => setRow(variant.id, 'sku', e.target.value)}
                        />
                        {errs.sku ? (
                          <p className="mt-1 text-xs text-destructive">{errs.sku}</p>
                        ) : null}
                      </td>
                      <td className="p-2">
                        <Input
                          aria-label={`Price for ${label(variant)}`}
                          aria-invalid={errs.priceMinor ? true : undefined}
                          className="h-8 w-28"
                          inputMode="decimal"
                          disabled={!canWrite || saving}
                          value={row.price}
                          onChange={(e) => setRow(variant.id, 'price', e.target.value)}
                        />
                        {errs.priceMinor ? (
                          <p className="mt-1 text-xs text-destructive">{errs.priceMinor}</p>
                        ) : null}
                      </td>
                      <td className="p-2">
                        <Input
                          aria-label={`Compare-at price for ${label(variant)}`}
                          aria-invalid={errs.compareAtMinor ? true : undefined}
                          className="h-8 w-28"
                          inputMode="decimal"
                          disabled={!canWrite || saving}
                          value={row.compareAt}
                          onChange={(e) => setRow(variant.id, 'compareAt', e.target.value)}
                        />
                        {errs.compareAtMinor ? (
                          <p className="mt-1 text-xs text-destructive">{errs.compareAtMinor}</p>
                        ) : null}
                        {errs._ ? <p className="mt-1 text-xs text-destructive">{errs._}</p> : null}
                      </td>
                      {canReadStock ? (
                        <td className="p-2 pt-3.5 text-right tabular-nums">
                          {stock.levels === null
                            ? '…'
                            : levels.reduce((sum, l) => sum + l.available, 0)}
                        </td>
                      ) : null}
                      {canWrite ? (
                        <td className="p-2">
                          {product.variants.length > 1 ? (
                            <Button
                              size="icon"
                              variant="ghost"
                              className="h-7 w-7"
                              aria-label={`Delete variant ${variant.sku}`}
                              onClick={() => remove(variant)}
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </Button>
                          ) : null}
                        </td>
                      ) : null}
                    </tr>
                    {open ? (
                      <tr className="border-t border-border bg-muted/20">
                        <td colSpan={columns} className="p-3">
                          <VariantPanel
                            product={product}
                            variant={variant}
                            canWrite={canWrite}
                            levels={canReadStock ? levels : null}
                            locations={stock.locations}
                            canAdjust={inventoryWrite?.can === true}
                            onSaved={onChanged}
                            onStockChanged={() => {
                              void stock.reload();
                              onChanged();
                            }}
                          />
                        </td>
                      </tr>
                    ) : null}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>

        {canAdd && adding ? (
          <AddVariant product={product} onDone={() => setAdding(false)} onAdded={onChanged} />
        ) : canAdd ? (
          <div>
            <Button variant="outline" size="sm" onClick={() => setAdding(true)}>
              <Plus className="h-3.5 w-3.5" aria-hidden />
              Add variant
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}

/** Everything about one variant: all fields, its image, and stock per location. */
function VariantPanel({
  product,
  variant,
  canWrite,
  levels,
  locations,
  canAdjust,
  onSaved,
  onStockChanged,
}: {
  product: ProductRecord;
  variant: VariantRecord;
  canWrite: boolean;
  levels: Level[] | null;
  locations: Location[];
  canAdjust: boolean;
  onSaved: () => void;
  onStockChanged: () => void;
}) {
  const [value, setValue] = useState<VariantFields>(() => variantToFields(variant));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [notice, setNotice] = useState<Notice>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => setValue(variantToFields(variant)), [variant]);

  async function save(event: FormEvent) {
    event.preventDefault();
    setNotice(null);
    const parsed = toVariantUpdatePayload(value);
    if (!parsed.ok) {
      setErrors(parsed.errors);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      await apiFetch(`/variants/${encodeURIComponent(variant.id)}`, {
        method: 'PATCH',
        body: parsed.value,
      });
      setNotice({ kind: 'success', text: 'Variant saved.' });
      onSaved();
    } catch (e) {
      setErrors(e instanceof ApiError ? e.errors : {});
      setNotice({ kind: 'destructive', text: messageOf(e, 'Could not save the variant.') });
    } finally {
      setBusy(false);
    }
  }

  async function setImage(mediaAssetId: string | null) {
    setNotice(null);
    try {
      await apiFetch(`/variants/${encodeURIComponent(variant.id)}/image`, {
        method: 'PUT',
        body: { mediaAssetId },
      });
      onSaved();
    } catch (e) {
      setNotice({ kind: 'destructive', text: messageOf(e, 'Could not set the image.') });
    }
  }

  return (
    <div className="flex flex-col gap-4">
      {notice ? <Alert variant={notice.kind}>{notice.text}</Alert> : null}
      <form onSubmit={save} noValidate className="flex flex-col gap-3">
        <fieldset disabled={!canWrite || busy}>
          <VariantFieldsForm
            idPrefix={`variant-${variant.id}`}
            errorPrefix=""
            value={value}
            onChange={setValue}
            errors={errors}
          />
        </fieldset>
        <p className="text-xs text-muted-foreground">
          {variant.marginPercent !== null
            ? `Margin ${formatMinor(variant.marginMinor ?? 0, variant.currency)} (${variant.marginPercent}%) at the saved price and cost.`
            : 'Set a cost to see the margin.'}
        </p>
        {canWrite ? (
          <div>
            <Button type="submit" size="sm" disabled={busy}>
              {busy ? 'Saving…' : 'Save variant'}
            </Button>
          </div>
        ) : null}
      </form>

      {product.images.length ? (
        <div className="flex flex-col gap-2">
          <p className="text-sm font-medium">Variant image</p>
          <div
            className="flex flex-wrap gap-2"
            role="radiogroup"
            aria-label={`Image for ${variant.sku}`}
          >
            <button
              type="button"
              role="radio"
              aria-checked={!variant.imageMediaAssetId}
              disabled={!canWrite}
              onClick={() => setImage(null)}
              className="flex h-14 w-14 items-center justify-center rounded border border-border text-xs text-muted-foreground aria-checked:ring-2 aria-checked:ring-ring"
            >
              None
            </button>
            {product.images.map((image) => (
              <button
                key={image.id}
                type="button"
                role="radio"
                aria-checked={variant.imageMediaAssetId === image.mediaAssetId}
                aria-label={image.alt || image.filename}
                disabled={!canWrite}
                onClick={() => setImage(image.mediaAssetId)}
                className="h-14 w-14 overflow-hidden rounded border border-border bg-muted aria-checked:ring-2 aria-checked:ring-ring"
              >
                {image.thumbnailUrl ? (
                  <img src={image.thumbnailUrl} alt="" className="h-full w-full object-cover" />
                ) : (
                  <span className="text-[10px] text-muted-foreground">{image.filename}</span>
                )}
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {levels ? (
        <StockByLocation
          variant={variant}
          levels={levels}
          locations={locations}
          canAdjust={canAdjust}
          onChanged={onStockChanged}
        />
      ) : null}
    </div>
  );
}

/** On hand, held and available at each active location, with a manual "set to" adjustment. */
function StockByLocation({
  variant,
  levels,
  locations,
  canAdjust,
  onChanged,
}: {
  variant: VariantRecord;
  levels: Level[];
  locations: Location[];
  canAdjust: boolean;
  onChanged: () => void;
}) {
  const [editing, setEditing] = useState<string | null>(null);
  const [quantity, setQuantity] = useState('');
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const levelAt = new Map(levels.map((l) => [l.location.id, l]));
  // Every active location, plus any inactive one that still has a level.
  const rows = [
    ...locations.map((loc) => ({
      id: loc.id,
      code: loc.code,
      name: loc.name,
      supplier: loc.supplier?.name ?? null,
    })),
    ...levels
      .filter((l) => !locations.some((loc) => loc.id === l.location.id))
      .map((l) => ({
        id: l.location.id,
        code: l.location.code,
        name: '(inactive)',
        supplier: null,
      })),
  ];

  async function submit(event: FormEvent, locationId: string) {
    event.preventDefault();
    setError(null);
    if (!/^\d+$/.test(quantity.trim())) {
      setError('Enter the new on-hand count as a whole number.');
      return;
    }
    if (!note.trim()) {
      setError('Say why: the note is kept in the stock ledger.');
      return;
    }
    setBusy(true);
    try {
      await apiFetch('/inventory/adjustments', {
        method: 'POST',
        body: {
          mode: 'set',
          variantId: variant.id,
          locationId,
          quantity: Number(quantity.trim()),
          note: note.trim(),
        },
      });
      setEditing(null);
      onChanged();
    } catch (e) {
      setError(messageOf(e, 'Could not adjust stock.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm font-medium">Stock by location</p>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <table className="w-full max-w-2xl text-sm">
        <thead className="text-left text-xs text-muted-foreground">
          <tr>
            <th className="py-1 pr-2">Location</th>
            <th className="py-1 pr-2 text-right">On hand</th>
            <th className="py-1 pr-2 text-right">Held</th>
            <th className="py-1 pr-2 text-right">Available</th>
            <th className="py-1" />
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => {
            const level = levelAt.get(row.id);
            return (
              <Fragment key={row.id}>
                <tr className="border-t border-border">
                  <td className="py-1.5 pr-2">
                    <span className="font-mono text-xs">{row.code}</span> {row.name}
                    {row.supplier ? (
                      <span className="text-xs text-muted-foreground">
                        {' '}
                        · {row.supplier} (synced)
                      </span>
                    ) : null}
                  </td>
                  <td className="py-1.5 pr-2 text-right tabular-nums">{level?.onHand ?? 0}</td>
                  <td className="py-1.5 pr-2 text-right tabular-nums">{level?.reserved ?? 0}</td>
                  <td className="py-1.5 pr-2 text-right tabular-nums">{level?.available ?? 0}</td>
                  <td className="py-1.5 text-right">
                    {canAdjust && row.name !== '(inactive)' ? (
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setEditing(editing === row.id ? null : row.id);
                          setQuantity(String(level?.onHand ?? 0));
                          setNote('');
                          setError(null);
                        }}
                      >
                        Adjust
                      </Button>
                    ) : null}
                  </td>
                </tr>
                {editing === row.id ? (
                  <tr>
                    <td colSpan={5} className="pb-2">
                      <form
                        onSubmit={(e) => submit(e, row.id)}
                        className="flex flex-wrap items-end gap-2"
                      >
                        <Field id={`qty-${variant.id}-${row.id}`} label="New on-hand count">
                          <Input
                            {...fieldProps(`qty-${variant.id}-${row.id}`)}
                            className="w-28"
                            inputMode="numeric"
                            autoFocus
                            value={quantity}
                            onChange={(e) => setQuantity(e.target.value)}
                          />
                        </Field>
                        <Field id={`note-${variant.id}-${row.id}`} label="Reason">
                          <Input
                            {...fieldProps(`note-${variant.id}-${row.id}`)}
                            className="w-64"
                            placeholder="Cycle count, damaged, found…"
                            maxLength={500}
                            value={note}
                            onChange={(e) => setNote(e.target.value)}
                          />
                        </Field>
                        <Button type="submit" size="sm" disabled={busy}>
                          {busy ? 'Saving…' : 'Set stock'}
                        </Button>
                        <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                          Cancel
                        </Button>
                      </form>
                    </td>
                  </tr>
                ) : null}
              </Fragment>
            );
          })}
        </tbody>
      </table>
      {rows.length === 0 ? (
        <p className="text-xs text-muted-foreground">No active locations.</p>
      ) : null}
    </div>
  );
}

/** A new variant: one value per option (an existing one or a new one), SKU and price. */
function AddVariant({
  product,
  onDone,
  onAdded,
}: {
  product: ProductRecord;
  onDone: () => void;
  onAdded: () => void;
}) {
  const count = product.optionTypes.length;
  const [value, setValue] = useState<VariantFields>(() => emptyVariantFields(count));
  const [errors, setErrors] = useState<FieldErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setError(null);
    const parsed = toAddVariantPayload(value, count);
    if (!parsed.ok) {
      setErrors(parsed.errors);
      return;
    }
    setErrors({});
    setBusy(true);
    try {
      await apiFetch(`/products/${encodeURIComponent(product.id)}/variants`, {
        method: 'POST',
        body: parsed.value,
      });
      onAdded();
      onDone();
    } catch (e) {
      setErrors(e instanceof ApiError ? e.errors : {});
      setError(messageOf(e, 'Could not add the variant.'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      onSubmit={submit}
      noValidate
      className="flex flex-col gap-3 rounded-md border border-border p-3"
    >
      <p className="text-sm font-medium">New variant</p>
      {error ? <Alert variant="destructive">{error}</Alert> : null}
      <fieldset disabled={busy} className="flex flex-col gap-3">
        <div className="grid gap-3 sm:grid-cols-3">
          {product.optionTypes.map((type, i) => {
            const id = `new-variant-option-${i}`;
            return (
              <Field
                key={type.id}
                id={id}
                label={type.name}
                error={errors[`optionValues.${i}`]}
                hint="Pick one or type a new value."
              >
                <Input
                  {...fieldProps(id, errors[`optionValues.${i}`])}
                  list={`${id}-values`}
                  value={value.optionValues[i] ?? ''}
                  onChange={(e) =>
                    setValue({
                      ...value,
                      optionValues: value.optionValues.map((v, vi) =>
                        vi === i ? e.target.value : v,
                      ),
                    })
                  }
                />
                <datalist id={`${id}-values`}>
                  {type.values.map((v) => (
                    <option key={v.id} value={v.value} />
                  ))}
                </datalist>
              </Field>
            );
          })}
        </div>
        <VariantFieldsForm
          idPrefix="new-variant"
          errorPrefix=""
          value={value}
          onChange={setValue}
          errors={errors}
        />
      </fieldset>
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={busy}>
          {busy ? 'Adding…' : 'Add variant'}
        </Button>
        <Button size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
