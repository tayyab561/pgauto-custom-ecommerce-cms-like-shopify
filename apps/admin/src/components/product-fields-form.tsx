'use client';

import { useList } from '@refinedev/core';
import type { ReactNode } from 'react';
import type { FieldErrors } from '../lib/api';
import { searchPreview, type ProductFields, type ProductStatus } from '../lib/product-form';
import { useStorefrontUrl } from './admin-providers';
import { Field, fieldProps } from './field';
import { RichTextEditor } from './rich-text-editor';
import { TagsInput } from './tags-input';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from './ui/card';
import { Input, Select, Textarea } from './ui/input';

interface Option {
  id: string;
  name: string;
  path?: string;
}

interface CollectionOption {
  id: string;
  title: string;
  isSmart: boolean;
}

/** Depth from a materialized path ("/wheels/alloy/" is 1), for indenting the category list. */
function depth(path: string | undefined): number {
  return path ? Math.max(0, path.split('/').filter(Boolean).length - 1) : 0;
}

function toggle(list: string[], id: string, on: boolean): string[] {
  return on ? (list.includes(id) ? list : [...list, id]) : list.filter((x) => x !== id);
}

/**
 * The product's own fields in a two-column layout like Shopify's: content,
 * `main` (media and variants on the edit screen) and SEO on the left;
 * status, organization and the quantity rule on the right. Shared by the
 * create and edit screens.
 */
export function ProductFormLayout({
  value,
  onChange,
  errors,
  disabled,
  main,
}: {
  value: ProductFields;
  onChange: (next: ProductFields) => void;
  errors: FieldErrors;
  disabled?: boolean;
  main?: ReactNode;
}) {
  const { result: brands } = useList<Option>({ resource: 'brands', pagination: { mode: 'off' } });
  const { result: categories } = useList<Option>({
    resource: 'categories',
    pagination: { mode: 'off' },
  });
  const { result: collections } = useList<CollectionOption>({
    resource: 'collections',
    pagination: { mode: 'off' },
  });
  const storefrontUrl = useStorefrontUrl();
  const set = <K extends keyof ProductFields>(key: K, v: ProductFields[K]) =>
    onChange({ ...value, [key]: v });
  const preview = searchPreview(value, storefrontUrl || 'https://your-store');

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <div className="flex min-w-0 flex-col gap-4">
        <Card>
          <CardContent className="flex flex-col gap-4">
            <fieldset disabled={disabled} className="contents">
              <Field id="title" label="Title" error={errors.title}>
                <Input
                  {...fieldProps('title', errors.title)}
                  placeholder='e.g. Forged Monoblock 20" (Set of 4)'
                  value={value.title}
                  onChange={(e) => set('title', e.target.value)}
                />
              </Field>
            </fieldset>
            <Field
              id="description"
              label="Description"
              error={errors.descriptionHtml ?? errors.description}
            >
              <RichTextEditor
                id="description"
                value={value.descriptionHtml}
                onChange={(html) => set('descriptionHtml', html)}
                disabled={disabled}
                invalid={Boolean(errors.descriptionHtml)}
                describedBy={errors.descriptionHtml ? 'description-error' : undefined}
                placeholder="Fitment notes, finish, what's in the box…"
              />
            </Field>
          </CardContent>
        </Card>

        {main}

        <Card>
          <CardHeader>
            <CardTitle>Search engine listing</CardTitle>
            <CardDescription>How this product can show up in Google.</CardDescription>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <div className="rounded-md bg-muted/50 p-3" aria-label="Search result preview">
              <p className="truncate text-xs text-muted-foreground">{preview.url}</p>
              <p className="truncate text-lg text-[#1a0dab]">{preview.title}</p>
              <p className="line-clamp-2 text-sm text-muted-foreground">
                {preview.description || 'Add a description to show a summary here.'}
              </p>
            </div>
            <fieldset disabled={disabled} className="flex flex-col gap-4">
              <Field
                id="metaTitle"
                label="Page title"
                error={errors.metaTitle}
                hint={`${value.metaTitle.length} of 70 characters used. Empty: the product title.`}
              >
                <Input
                  {...fieldProps('metaTitle', errors.metaTitle)}
                  value={value.metaTitle}
                  onChange={(e) => set('metaTitle', e.target.value)}
                />
              </Field>
              <Field
                id="metaDescription"
                label="Meta description"
                error={errors.metaDescription}
                hint={`${value.metaDescription.length} of 160 characters used. Empty: the start of the description.`}
              >
                <Textarea
                  {...fieldProps('metaDescription', errors.metaDescription)}
                  rows={3}
                  value={value.metaDescription}
                  onChange={(e) => set('metaDescription', e.target.value)}
                />
              </Field>
              <Field
                id="handle"
                label="URL handle"
                error={errors.handle}
                hint="Leave empty to build it from the title."
              >
                <div className="flex items-center gap-1">
                  <span className="shrink-0 text-sm text-muted-foreground">/products/</span>
                  <Input
                    {...fieldProps('handle', errors.handle)}
                    value={value.handle}
                    onChange={(e) => set('handle', e.target.value)}
                  />
                </div>
              </Field>
            </fieldset>
          </CardContent>
        </Card>
      </div>

      <fieldset disabled={disabled} className="flex min-w-0 flex-col gap-4">
        <Card>
          <CardHeader>
            <CardTitle>Status</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <Field
              id="status"
              label="Status"
              error={errors.status}
              hint="Active products show on the storefront once published."
            >
              <Select
                {...fieldProps('status', errors.status)}
                value={value.status}
                onChange={(e) => set('status', e.target.value as ProductStatus)}
              >
                <option value="DRAFT">Draft</option>
                <option value="ACTIVE">Active</option>
                <option value="ARCHIVED">Archived</option>
              </Select>
            </Field>
            <Field
              id="publishedAt"
              label="Published at"
              error={errors.publishedAt}
              hint="Empty: set when the product first goes active. A future time schedules it."
            >
              <Input
                {...fieldProps('publishedAt', errors.publishedAt)}
                type="datetime-local"
                value={value.publishedAt}
                onChange={(e) => set('publishedAt', e.target.value)}
              />
            </Field>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Product organization</CardTitle>
          </CardHeader>
          <CardContent className="flex flex-col gap-4">
            <Field id="productType" label="Type" error={errors.productType}>
              <Input
                {...fieldProps('productType', errors.productType)}
                placeholder="e.g. Wheels, Ceramic coating"
                value={value.productType}
                onChange={(e) => set('productType', e.target.value)}
              />
            </Field>
            <Field id="vendor" label="Vendor" error={errors.vendor}>
              <Input
                {...fieldProps('vendor', errors.vendor)}
                value={value.vendor}
                onChange={(e) => set('vendor', e.target.value)}
              />
            </Field>
            <Field id="brandId" label="Brand" error={errors.brandId}>
              <Select
                {...fieldProps('brandId', errors.brandId)}
                value={value.brandId}
                onChange={(e) => set('brandId', e.target.value)}
              >
                <option value="">No brand</option>
                {brands.data.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </Select>
            </Field>
            <CheckList
              id="categoryIds"
              label="Categories"
              error={errors.categoryIds}
              empty="No categories yet."
              items={categories.data.map((c) => ({
                id: c.id,
                label: c.name,
                indent: depth(c.path),
              }))}
              selected={value.categoryIds}
              onToggle={(id, on) => set('categoryIds', toggle(value.categoryIds, id, on))}
            />
            <CheckList
              id="collectionIds"
              label="Collections"
              error={errors.collectionIds}
              empty="No collections yet."
              hint="Automatic collections fill themselves from their rules."
              items={collections.data.map((c) => ({
                id: c.id,
                label: c.isSmart ? `${c.title} (automatic)` : c.title,
                locked: c.isSmart,
              }))}
              selected={value.collectionIds}
              onToggle={(id, on) => set('collectionIds', toggle(value.collectionIds, id, on))}
            />
            <Field id="tags" label="Tags" error={undefined}>
              <TagsInput
                id="tags"
                value={value.tags}
                onChange={(tags) => set('tags', tags)}
                disabled={disabled}
                error={errors.tags}
              />
            </Field>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Quantity rule</CardTitle>
            <CardDescription>Wheels sold in sets: 4 and 4.</CardDescription>
          </CardHeader>
          <CardContent className="grid grid-cols-2 gap-3">
            <Field
              id="minOrderQuantity"
              label="Minimum"
              error={errors.minOrderQuantity}
              hint="Empty means 1."
            >
              <Input
                {...fieldProps('minOrderQuantity', errors.minOrderQuantity)}
                inputMode="numeric"
                value={value.minOrderQuantity}
                onChange={(e) => set('minOrderQuantity', e.target.value)}
              />
            </Field>
            <Field
              id="orderQuantityStep"
              label="In steps of"
              error={errors.orderQuantityStep}
              hint="Empty means 1."
            >
              <Input
                {...fieldProps('orderQuantityStep', errors.orderQuantityStep)}
                inputMode="numeric"
                value={value.orderQuantityStep}
                onChange={(e) => set('orderQuantityStep', e.target.value)}
              />
            </Field>
          </CardContent>
        </Card>
      </fieldset>
    </div>
  );
}

function CheckList({
  id,
  label,
  items,
  selected,
  onToggle,
  error,
  hint,
  empty,
}: {
  id: string;
  label: string;
  items: Array<{ id: string; label: string; indent?: number; locked?: boolean }>;
  selected: string[];
  onToggle: (id: string, on: boolean) => void;
  error?: string;
  hint?: string;
  empty: string;
}) {
  return (
    <fieldset
      className="flex flex-col gap-1.5"
      aria-describedby={error ? `${id}-error` : undefined}
    >
      <legend className="mb-1.5 text-sm font-medium">{label}</legend>
      {items.length === 0 ? (
        <p className="text-xs text-muted-foreground">{empty}</p>
      ) : (
        <div className="max-h-48 overflow-y-auto rounded-md border border-border p-2">
          {items.map((item) => (
            <label
              key={item.id}
              className="flex items-center gap-2 py-0.5 text-sm"
              style={{ paddingLeft: `${(item.indent ?? 0) * 1}rem` }}
            >
              <input
                type="checkbox"
                className="h-4 w-4"
                disabled={item.locked}
                checked={selected.includes(item.id)}
                onChange={(e) => onToggle(item.id, e.target.checked)}
              />
              <span className={item.locked ? 'text-muted-foreground' : undefined}>
                {item.label}
              </span>
            </label>
          ))}
        </div>
      )}
      {error ? (
        <p id={`${id}-error`} className="text-xs text-destructive">
          {error}
        </p>
      ) : hint ? (
        <p className="text-xs text-muted-foreground">{hint}</p>
      ) : null}
    </fieldset>
  );
}
