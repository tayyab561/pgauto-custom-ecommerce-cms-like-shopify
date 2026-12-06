'use client';

import { STATE_CODES, type AddressForm } from '../../lib/address';

const FIELDS: Array<{
  key: keyof AddressForm;
  label: string;
  autoComplete: string;
  optional?: boolean;
}> = [
  { key: 'firstName', label: 'First name', autoComplete: 'given-name' },
  { key: 'lastName', label: 'Last name', autoComplete: 'family-name' },
  { key: 'company', label: 'Company', autoComplete: 'organization', optional: true },
  { key: 'line1', label: 'Address', autoComplete: 'address-line1' },
  { key: 'line2', label: 'Apartment, suite', autoComplete: 'address-line2', optional: true },
  { key: 'city', label: 'City', autoComplete: 'address-level2' },
  { key: 'postalCode', label: 'ZIP code', autoComplete: 'postal-code' },
  { key: 'phone', label: 'Phone', autoComplete: 'tel', optional: true },
];

export function AddressFields({
  prefix,
  value,
  errors,
  onChange,
}: {
  prefix: string;
  value: AddressForm;
  errors: Record<string, string>;
  onChange: (next: AddressForm) => void;
}) {
  const set = (key: keyof AddressForm, v: string) => onChange({ ...value, [key]: v });
  return (
    <div className="address">
      {FIELDS.map((field) => (
        <label key={field.key}>
          {field.label}
          {field.optional && <span className="rule"> (optional)</span>}
          <input
            name={`${prefix}-${field.key}`}
            autoComplete={`section-${prefix} ${field.autoComplete}`}
            value={value[field.key]}
            onChange={(e) => set(field.key, e.target.value)}
            aria-invalid={errors[field.key] ? true : undefined}
          />
          {errors[field.key] && <span className="error">{errors[field.key]}</span>}
        </label>
      ))}
      <label>
        State
        <select
          name={`${prefix}-region`}
          autoComplete={`section-${prefix} address-level1`}
          value={value.region}
          onChange={(e) => set('region', e.target.value)}
          aria-invalid={errors.region ? true : undefined}
        >
          <option value="">Choose…</option>
          {STATE_CODES.map((code) => (
            <option key={code} value={code}>
              {code}
            </option>
          ))}
        </select>
        {errors.region && <span className="error">{errors.region}</span>}
      </label>
      <p className="rule">We ship within the United States only.</p>
    </div>
  );
}
