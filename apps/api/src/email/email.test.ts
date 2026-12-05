import { describe, expect, it } from 'vitest';
import { MailerError, ResendMailer } from './mailer';
import { escapeHtml, orderConfirmationEmail, supplierOrderEmail } from './email-templates';
import { orderStatusToken, verifyOrderStatusToken } from './email-config';

/** Unit tests for the M7 email seam: the Resend client (fetch faked), templates, status-link tokens. */

function fakeFetch(status: number, body: unknown) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const impl = ((url: string, init: RequestInit) => {
    calls.push({ url, init });
    return Promise.resolve(
      new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }),
    );
  }) as unknown as typeof fetch;
  return { impl, calls };
}

const message = {
  to: 'buyer@example.test',
  subject: 'Order #1 confirmed',
  text: 'hello',
  html: '<p>hello</p>',
  idempotencyKey: 'order_confirmation:abc',
};

describe('ResendMailer', () => {
  it('posts one message with the key, the sender and the idempotency key', async () => {
    const { impl, calls } = fakeFetch(200, { id: 'msg_123' });
    const mailer = new ResendMailer('re_test_key', 'Store <orders@store.test>', impl);
    await expect(mailer.send(message)).resolves.toEqual({ messageId: 'msg_123' });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('https://api.resend.com/emails');
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers).toMatchObject({
      Authorization: 'Bearer re_test_key',
      'Idempotency-Key': 'order_confirmation:abc',
    });
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({
      from: 'Store <orders@store.test>',
      to: ['buyer@example.test'],
      subject: 'Order #1 confirmed',
      text: 'hello',
      html: '<p>hello</p>',
    });
  });

  it('retries 429 and 5xx, not other refusals; never leaks the key in errors', async () => {
    for (const [status, retryable] of [
      [429, true],
      [503, true],
      [422, false],
      [401, false],
    ] as const) {
      const mailer = new ResendMailer('re_secret_key', 'x@store.test', fakeFetch(status, {}).impl);
      const err = await mailer.send(message).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MailerError);
      expect((err as MailerError).retryable).toBe(retryable);
      expect((err as Error).message).not.toContain('re_secret_key');
    }
    const garbled = new ResendMailer('k', 'x@store.test', fakeFetch(200, 'not json').impl);
    await expect(garbled.send(message)).rejects.toMatchObject({ retryable: true });
    const down = new ResendMailer('k', 'x@store.test', (() =>
      Promise.reject(new TypeError('fetch failed'))) as unknown as typeof fetch);
    await expect(down.send(message)).rejects.toMatchObject({ retryable: true });
  });
});

describe('templates', () => {
  it('escapes everything a customer or supplier could have typed', () => {
    expect(escapeHtml(`<img src=x onerror="a">&'`)).toBe(
      '&lt;img src=x onerror=&quot;a&quot;&gt;&amp;&#39;',
    );
    const rendered = orderConfirmationEmail(
      {
        orderNumber: 7,
        currency: 'USD',
        lines: [
          {
            title: '<script>alert(1)</script> Wheel',
            sku: 'W-1',
            options: { Finish: '<b>Gloss</b>' },
            quantity: 4,
            unitPriceMinor: 25_000,
            totalMinor: 100_000,
          },
        ],
        subtotalMinor: 100_000,
        discountMinor: 10_000,
        discountCode: 'SAVE10',
        shippingMinor: 1_500,
        taxMinor: 1_234,
        totalMinor: 92_734,
        shippingMethod: 'Ground',
        shippingAddress: {
          firstName: '<Pat>',
          lastName: 'Driver',
          line1: '100 Main St',
          city: 'Orlando',
          region: 'FL',
          postalCode: '32801',
          countryCode: 'US',
        },
      },
      'https://store.test/orders/status/o1/tok',
    );
    expect(rendered.html).not.toContain('<script>');
    expect(rendered.html).not.toContain('<b>Gloss');
    expect(rendered.html).not.toContain('<Pat>');
    expect(rendered.html).toContain('&lt;script&gt;');
    expect(rendered.text).toContain('927.34');
    expect(rendered.text).toContain('SAVE10');
  });

  it('a supplier work order carries no prices', () => {
    const rendered = supplierOrderEmail({
      orderNumber: 9,
      supplierName: 'RimSource',
      warehouseCode: 'FL',
      shippingMethod: 'Ground',
      shippingAddress: null,
      lines: [{ title: 'Wheel', sku: 'W-1', supplierSku: 'RS-1', quantity: 4 }],
    });
    expect(rendered.text).toContain('4 × RS-1');
    expect(`${rendered.text}${rendered.html}`).not.toMatch(/\$|USD/);
  });
});

describe('order status links', () => {
  it('verify only for the order they were made for', () => {
    const token = orderStatusToken('order-1');
    expect(verifyOrderStatusToken('order-1', token)).toBe(true);
    expect(verifyOrderStatusToken('order-2', token)).toBe(false);
    expect(verifyOrderStatusToken('order-1', `${token}x`)).toBe(false);
    expect(verifyOrderStatusToken('order-1', '')).toBe(false);
  });
});
