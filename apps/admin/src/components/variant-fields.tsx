'use client';

import type { FieldErrors } from '../lib/api';
import type { VariantFields } from '../lib/product-form';
import { Field, fieldProps } from './field';
import { Input } from './ui/input';

/** One variant's editable fields. `prefix` keys errors like the API (`variants.0.sku`). */
export function VariantFieldsForm({
  idPrefix,
  errorPrefix,
  value,
  onChange,
  errors,
}: {
  idPrefix: string;
  errorPrefix: string;
  value: VariantFields;
  onChange: (next: VariantFields) => void;
  errors: FieldErrors;
}) {
  const set = <K extends keyof VariantFields>(key: K, v: VariantFields[K]) =>
    onChange({ ...value, [key]: v });
  const err = (field: string) => errors[`${errorPrefix}${field}`];
  const text = (
    key: 'sku' | 'barcode' | 'gtin' | 'mpn',
    label: string,
    errorKey = key,
    hint?: string,
  ) => {
    const id = `${idPrefix}-${key}`;
    return (
      <Field id={id} label={label} error={err(errorKey)} hint={hint}>
        <Input
          {...fieldProps(id, err(errorKey))}
          value={value[key]}
          onChange={(e) => set(key, e.target.value)}
        />
      </Field>
    );
  };
  const amount = (
    key: 'price' | 'compareAt' | 'cost',
    label: string,
    errorKey: string,
    hint?: string,
  ) => {
    const id = `${idPrefix}-${key}`;
    return (
      <Field id={id} label={label} error={err(errorKey)} hint={hint}>
        <Input
          {...fieldProps(id, err(errorKey))}
          inputMode="decimal"
          placeholder="0.00"
          value={value[key]}
          onChange={(e) => set(key, e.target.value)}
        />
      </Field>
    );
  };

  const whole = (
    key: 'weightGrams' | 'lengthMm' | 'widthMm' | 'heightMm',
    label: string,
    hint?: string,
  ) => {
    const id = `${idPrefix}-${key}`;
    return (
      <Field id={id} label={label} error={err(key)} hint={hint}>
        <Input
          {...fieldProps(id, err(key))}
          inputMode="numeric"
          value={value[key]}
          onChange={(e) => set(key, e.target.value)}
        />
      </Field>
    );
  };

  return (
    <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {text('sku', 'SKU')}
      {amount('price', 'Price per unit (USD)', 'priceMinor', 'Wheels: the price of one wheel.')}
      {amount('compareAt', 'Compare-at price', 'compareAtMinor')}
      {amount('cost', 'Cost', 'costMinor', 'Never shown to shoppers.')}
      {whole('weightGrams', 'Weight (grams)', 'For shipping rates by weight.')}
      {whole('lengthMm', 'Length (mm)')}
      {whole('widthMm', 'Width (mm)')}
      {whole('heightMm', 'Height (mm)')}
      {text('gtin', 'GTIN / UPC', 'gtin', 'Needed for Google Shopping.')}
      {text('mpn', 'MPN')}
      {text('barcode', 'Barcode')}
    </div>
  );
}
