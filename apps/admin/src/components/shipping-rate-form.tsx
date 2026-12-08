'use client';

import type { FieldErrors } from '../lib/api';
import type { RateKind, ShippingRateFields } from '../lib/shipping-rate-form';
import { Field, fieldProps } from './field';
import { Input, Select } from './ui/input';

export function ShippingRateForm({
  value,
  onChange,
  errors,
  disabled,
}: {
  value: ShippingRateFields;
  onChange: (next: ShippingRateFields) => void;
  errors: FieldErrors;
  disabled?: boolean;
}) {
  const set = <K extends keyof ShippingRateFields>(key: K, v: ShippingRateFields[K]) =>
    onChange({ ...value, [key]: v });
  const amount = (
    key: 'amount' | 'freeOver' | 'minSubtotal' | 'maxSubtotal',
    errorKey: string,
    label: string,
    hint?: string,
  ) => (
    <Field id={key} label={label} error={errors[errorKey]} hint={hint}>
      <Input
        {...fieldProps(key, errors[errorKey])}
        inputMode="decimal"
        placeholder="0.00"
        value={value[key]}
        onChange={(e) => set(key, e.target.value)}
      />
    </Field>
  );
  const grams = (key: 'minWeightGrams' | 'maxWeightGrams', label: string, hint?: string) => (
    <Field id={key} label={label} error={errors[key]} hint={hint}>
      <Input
        {...fieldProps(key, errors[key])}
        inputMode="numeric"
        value={value[key]}
        onChange={(e) => set(key, e.target.value)}
      />
    </Field>
  );

  return (
    <fieldset disabled={disabled} className="grid gap-4 md:grid-cols-2">
      <Field id="name" label="Name shown at checkout" error={errors.name}>
        <Input
          {...fieldProps('name', errors.name)}
          value={value.name}
          onChange={(e) => set('name', e.target.value)}
        />
      </Field>
      <Field id="kind" label="Applies to" error={errors.kind}>
        <Select
          {...fieldProps('kind', errors.kind)}
          value={value.kind}
          onChange={(e) => set('kind', e.target.value as RateKind)}
        >
          <option value="FLAT">Every order (flat)</option>
          <option value="PRICE">Orders in a subtotal range</option>
          <option value="WEIGHT">Orders in a weight range</option>
        </Select>
      </Field>
      {amount('amount', 'amountMinor', 'Price (USD)')}
      {amount('freeOver', 'freeOverMinor', 'Free when subtotal is at least', 'Empty: never free.')}
      {value.kind === 'PRICE' ? (
        <>
          {amount('minSubtotal', 'minSubtotalMinor', 'Subtotal from', 'Empty: no minimum.')}
          {amount(
            'maxSubtotal',
            'maxSubtotalMinor',
            'Subtotal under',
            'Empty: no maximum. Orders at exactly this amount do not qualify.',
          )}
        </>
      ) : null}
      {value.kind === 'WEIGHT' ? (
        <>
          {grams('minWeightGrams', 'Weight from (grams)', 'Empty: no minimum.')}
          {grams('maxWeightGrams', 'Weight under (grams)', 'Empty: no maximum.')}
        </>
      ) : null}
      <Field
        id="position"
        label="Position"
        error={errors.position}
        hint="Lower numbers show first."
      >
        <Input
          {...fieldProps('position', errors.position)}
          inputMode="numeric"
          value={value.position}
          onChange={(e) => set('position', e.target.value)}
        />
      </Field>
      <div className="flex items-center gap-2 self-end pb-2">
        <input
          id="isActive"
          type="checkbox"
          className="h-4 w-4"
          checked={value.isActive}
          onChange={(e) => set('isActive', e.target.checked)}
        />
        <label htmlFor="isActive" className="text-sm">
          Offered at checkout
        </label>
      </div>
    </fieldset>
  );
}
