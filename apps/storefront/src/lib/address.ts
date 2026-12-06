import { US_STATE_CODES, usAddressSchema, type UsAddress } from '@pgautohub/shared/browser';

/**
 * The checkout address form. Validated in the browser with the same shared
 * schema the API enforces, so the shopper sees the server's rules before
 * submitting (the server still checks).
 */

export const STATE_CODES = US_STATE_CODES;

export type AddressForm = Record<
  | 'firstName'
  | 'lastName'
  | 'company'
  | 'line1'
  | 'line2'
  | 'city'
  | 'region'
  | 'postalCode'
  | 'phone',
  string
>;

export const EMPTY_ADDRESS: AddressForm = {
  firstName: '',
  lastName: '',
  company: '',
  line1: '',
  line2: '',
  city: '',
  region: '',
  postalCode: '',
  phone: '',
};

export function addressToForm(address: UsAddress | null | undefined): AddressForm {
  if (!address) return { ...EMPTY_ADDRESS };
  return {
    firstName: address.firstName,
    lastName: address.lastName,
    company: address.company ?? '',
    line1: address.line1,
    line2: address.line2 ?? '',
    city: address.city,
    region: address.region,
    postalCode: address.postalCode,
    phone: address.phone ?? '',
  };
}

/** Form → API payload: blank optional fields are omitted, not sent as "". */
export function formToAddress(
  form: AddressForm,
): { ok: true; address: UsAddress } | { ok: false; errors: Record<string, string> } {
  const candidate: Record<string, string> = { countryCode: 'US' };
  for (const [key, value] of Object.entries(form)) {
    const trimmed = value.trim();
    if (trimmed) candidate[key] = trimmed;
  }
  const parsed = usAddressSchema.safeParse(candidate);
  if (parsed.success) return { ok: true, address: parsed.data };
  const errors: Record<string, string> = {};
  for (const issue of parsed.error.issues) {
    const key = String(issue.path[0] ?? 'form');
    errors[key] ??= issue.code === 'invalid_type' ? 'Required' : issue.message;
  }
  return { ok: false, errors };
}
