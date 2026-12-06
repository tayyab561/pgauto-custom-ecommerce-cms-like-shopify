import { format, money, usAddressSchema } from '@pgautohub/shared';

/**
 * Transactional email bodies (M7) as pure functions: data in, subject + text
 * + HTML out. Every interpolated value is HTML-escaped; nothing here reads
 * the database or the clock, so each template is unit-tested on its own.
 *
 * Kept deliberately plain (no template engine, no images): these are
 * receipts and work orders, and plain mail is what reaches inboxes.
 */

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
}

export interface EmailLine {
  title: string;
  sku: string;
  options: Record<string, string> | null;
  quantity: number;
  unitPriceMinor: number;
  totalMinor: number;
}

export interface OrderEmailData {
  orderNumber: number;
  currency: string;
  lines: EmailLine[];
  subtotalMinor: number;
  discountMinor: number;
  discountCode: string | null;
  shippingMinor: number;
  taxMinor: number;
  totalMinor: number;
  shippingMethod: string | null;
  shippingAddress: unknown;
}

const STORE_NAME = 'PG Auto Hub';

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const price = (minor: number, currency: string) => format(money(minor, currency));

function optionsLabel(options: Record<string, string> | null): string {
  if (!options) return '';
  const parts = Object.entries(options).map(([k, v]) => `${k}: ${v}`);
  return parts.length ? ` (${parts.join(', ')})` : '';
}

/** The address as lines of text; an unreadable snapshot renders as nothing rather than garbage. */
export function addressLines(address: unknown): string[] {
  const parsed = usAddressSchema.safeParse(address);
  if (!parsed.success) return [];
  const a = parsed.data;
  return [
    `${a.firstName} ${a.lastName}`,
    ...(a.company ? [a.company] : []),
    a.line1,
    ...(a.line2 ? [a.line2] : []),
    `${a.city}, ${a.region} ${a.postalCode}`,
    a.countryCode,
    ...(a.phone ? [`Phone: ${a.phone}`] : []),
  ];
}

function layout(title: string, bodyHtml: string): string {
  return [
    '<!DOCTYPE html><html><body style="font-family:Arial,sans-serif;color:#222;max-width:640px">',
    `<h2>${escapeHtml(title)}</h2>`,
    bodyHtml,
    `<p style="color:#777;font-size:12px">${escapeHtml(STORE_NAME)}</p>`,
    '</body></html>',
  ].join('');
}

const paragraph = (text: string) => `<p>${escapeHtml(text)}</p>`;
const block = (lines: string[]) => `<p>${lines.map(escapeHtml).join('<br>')}</p>`;
const link = (url: string, label: string) =>
  `<p><a href="${escapeHtml(url)}">${escapeHtml(label)}</a></p>`;

function totalsRows(order: OrderEmailData): Array<[string, string]> {
  const c = order.currency;
  return [
    ['Subtotal', price(order.subtotalMinor, c)],
    ...(order.discountMinor > 0
      ? [
          [`Discount (${order.discountCode ?? 'code'})`, `-${price(order.discountMinor, c)}`] as [
            string,
            string,
          ],
        ]
      : []),
    [
      `Shipping${order.shippingMethod ? ` (${order.shippingMethod})` : ''}`,
      price(order.shippingMinor, c),
    ],
    ['Tax', price(order.taxMinor, c)],
    ['Total', price(order.totalMinor, c)],
  ];
}

export function orderConfirmationEmail(order: OrderEmailData, statusUrl: string): RenderedEmail {
  const c = order.currency;
  const subject = `Order #${order.orderNumber} confirmed`;
  const lineText = order.lines.map(
    (l) =>
      `${l.quantity} × ${l.title}${optionsLabel(l.options)} [${l.sku}] — ${price(l.totalMinor, c)}`,
  );
  const totals = totalsRows(order);
  const address = addressLines(order.shippingAddress);
  const text = [
    `Thank you for your order. We've received your payment for order #${order.orderNumber}.`,
    '',
    ...lineText,
    '',
    ...totals.map(([k, v]) => `${k}: ${v}`),
    '',
    'Shipping to:',
    ...address,
    '',
    "We'll email you tracking details as soon as your items ship.",
    `Order status: ${statusUrl}`,
  ].join('\n');
  const rows = order.lines
    .map(
      (l) =>
        `<tr><td>${l.quantity} × ${escapeHtml(l.title + optionsLabel(l.options))}<br><small>${escapeHtml(l.sku)}</small></td><td align="right">${escapeHtml(price(l.totalMinor, c))}</td></tr>`,
    )
    .join('');
  const totalHtml = totals
    .map(([k, v]) => `<tr><td>${escapeHtml(k)}</td><td align="right">${escapeHtml(v)}</td></tr>`)
    .join('');
  const html = layout(
    subject,
    paragraph(
      `Thank you for your order. We've received your payment for order #${order.orderNumber}.`,
    ) +
      `<table width="100%" cellpadding="4">${rows}${totalHtml}</table>` +
      paragraph('Shipping to:') +
      block(address) +
      paragraph("We'll email you tracking details as soon as your items ship.") +
      link(statusUrl, 'View your order status'),
  );
  return { subject, text, html };
}

export interface SupplierOrderData {
  orderNumber: number;
  supplierName: string;
  warehouseCode: string | null;
  shippingMethod: string | null;
  shippingAddress: unknown;
  /** Units this warehouse ships; supplierSku when the supplier's catalog link is known. */
  lines: Array<{ title: string; sku: string; supplierSku: string | null; quantity: number }>;
}

/**
 * The dropship work order: what to send where. No prices — the supplier
 * invoices us on its own terms and needs none of the customer's.
 */
export function supplierOrderEmail(data: SupplierOrderData): RenderedEmail {
  const subject = `Dropship order #${data.orderNumber}${data.warehouseCode ? ` (${data.warehouseCode})` : ''}`;
  const lineText = data.lines.map(
    (l) =>
      `${l.quantity} × ${l.supplierSku ?? '(no supplier SKU)'} — our SKU ${l.sku} — ${l.title}`,
  );
  const address = addressLines(data.shippingAddress);
  const intro = `Please ship the following for ${STORE_NAME} order #${data.orderNumber}${data.warehouseCode ? ` from warehouse ${data.warehouseCode}` : ''}.`;
  const reply = `Reply to this email with the carrier and tracking number once it has shipped, quoting order #${data.orderNumber}.`;
  const text = [
    `Hello ${data.supplierName},`,
    '',
    intro,
    '',
    ...lineText,
    '',
    `Ship to${data.shippingMethod ? ` (${data.shippingMethod})` : ''}:`,
    ...address,
    '',
    reply,
  ].join('\n');
  const rows = data.lines
    .map(
      (l) =>
        `<tr><td>${l.quantity}</td><td>${escapeHtml(l.supplierSku ?? '(no supplier SKU)')}</td><td>${escapeHtml(l.sku)}</td><td>${escapeHtml(l.title)}</td></tr>`,
    )
    .join('');
  const html = layout(
    subject,
    paragraph(`Hello ${data.supplierName},`) +
      paragraph(intro) +
      `<table cellpadding="4" border="1" style="border-collapse:collapse"><tr><th>Qty</th><th>Your SKU</th><th>Our SKU</th><th>Item</th></tr>${rows}</table>` +
      paragraph(`Ship to${data.shippingMethod ? ` (${data.shippingMethod})` : ''}:`) +
      block(address) +
      paragraph(reply),
  );
  return { subject, text, html };
}

/**
 * Withdraws a dropship work order the supplier has already been sent: the
 * order was cancelled before anything shipped (hardening pass 3). Without it
 * the supplier ships goods we have refunded and restocked.
 */
export function supplierOrderCancelledEmail(data: {
  orderNumber: number;
  supplierName: string;
  warehouseCode: string | null;
  lines: Array<{ title: string; sku: string; quantity: number }>;
}): RenderedEmail {
  const subject = `CANCELLED: dropship order #${data.orderNumber}${data.warehouseCode ? ` (${data.warehouseCode})` : ''}`;
  const intro = `${STORE_NAME} order #${data.orderNumber} has been cancelled. Please do not ship it. If it has already left, reply with the carrier and tracking number.`;
  const lineText = data.lines.map((l) => `${l.quantity} × our SKU ${l.sku} — ${l.title}`);
  const text = [`Hello ${data.supplierName},`, '', intro, '', ...lineText].join('\n');
  const html = layout(
    subject,
    paragraph(`Hello ${data.supplierName},`) + paragraph(intro) + block(lineText),
  );
  return { subject, text, html };
}

export function shipmentShippedEmail(data: {
  orderNumber: number;
  carrier: string;
  trackingNumber: string;
  lines: Array<{ title: string; quantity: number }>;
  statusUrl: string;
}): RenderedEmail {
  const subject = `Order #${data.orderNumber} has shipped`;
  const items = data.lines.map((l) => `${l.quantity} × ${l.title}`);
  const tracking = `${data.carrier} tracking number: ${data.trackingNumber}`;
  const text = [
    `Good news: part or all of order #${data.orderNumber} is on its way.`,
    '',
    ...items,
    '',
    tracking,
    `Order status: ${data.statusUrl}`,
  ].join('\n');
  const html = layout(
    subject,
    paragraph(`Good news: part or all of order #${data.orderNumber} is on its way.`) +
      block(items) +
      paragraph(tracking) +
      link(data.statusUrl, 'View your order status'),
  );
  return { subject, text, html };
}

export function refundIssuedEmail(data: {
  orderNumber: number;
  amountMinor: number;
  currency: string;
  statusUrl: string;
}): RenderedEmail {
  const amount = price(data.amountMinor, data.currency);
  const subject = `Refund for order #${data.orderNumber}`;
  const body = `We've refunded ${amount} for order #${data.orderNumber} to your original payment method. Banks usually show it within 5–10 business days.`;
  return {
    subject,
    text: [body, '', `Order status: ${data.statusUrl}`].join('\n'),
    html: layout(subject, paragraph(body) + link(data.statusUrl, 'View your order status')),
  };
}

export function passwordResetEmail(resetUrl: string, validMinutes: number): RenderedEmail {
  const subject = 'Reset your password';
  const body = `Someone asked to reset the password for your ${STORE_NAME} account. If it was you, use this link within ${validMinutes} minutes. If it wasn't, ignore this email — your password stays the same.`;
  return {
    subject,
    text: [body, '', resetUrl].join('\n'),
    html: layout(subject, paragraph(body) + link(resetUrl, 'Choose a new password')),
  };
}

export function emailVerificationEmail(verifyUrl: string, validHours: number): RenderedEmail {
  const subject = 'Confirm your email address';
  const body = `Confirm this address for your ${STORE_NAME} account. The link works for ${validHours} hours.`;
  return {
    subject,
    text: [body, '', verifyUrl].join('\n'),
    html: layout(subject, paragraph(body) + link(verifyUrl, 'Confirm my email')),
  };
}

/** An operator alert: a short subject and a few lines of facts. */
export function alertEmail(title: string, facts: string[]): RenderedEmail {
  const subject = `[${STORE_NAME}] ${title}`;
  return {
    subject,
    text: facts.join('\n'),
    html: layout(title, block(facts)),
  };
}
