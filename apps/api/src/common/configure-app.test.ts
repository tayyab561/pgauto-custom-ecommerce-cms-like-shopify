import { afterEach, describe, expect, it } from 'vitest';
import { Module, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { configureApp, trustProxySetting } from './configure-app';

@Module({})
class EmptyModule {}

/**
 * Hardening pass 3: who may set the client address that per-IP rate limits
 * and the audit trail use. No database: an empty app with the real
 * configuration.
 */
describe('trust proxy', () => {
  let app: INestApplication | undefined;

  afterEach(async () => {
    delete process.env.TRUST_PROXY;
    await app?.close();
    app = undefined;
  });

  async function trustFn(): Promise<(addr: string, hop: number) => boolean> {
    app = await NestFactory.create(EmptyModule, { logger: false });
    configureApp(app);
    const express = app.getHttpAdapter().getInstance() as {
      get: (name: string) => (addr: string, hop: number) => boolean;
    };
    return express.get('trust proxy fn');
  }

  it('trusts private-network proxies only: a public peer cannot choose its own address', async () => {
    const trusts = await trustFn();
    // A client on the internet connecting straight to the API port, with a
    // forged X-Forwarded-For: its header is ignored.
    expect(trusts('203.0.113.9', 0)).toBe(false);
    expect(trusts('2001:db8::1', 0)).toBe(false);
    // Caddy or the storefront on the same host or Docker network.
    expect(trusts('127.0.0.1', 0)).toBe(true);
    expect(trusts('::1', 0)).toBe(true);
    expect(trusts('172.18.0.5', 0)).toBe(true);
    expect(trusts('10.0.0.7', 1)).toBe(true);
  });

  it('TRUST_PROXY names the proxies; trusting everyone is refused', async () => {
    process.env.TRUST_PROXY = '198.51.100.10';
    const trusts = await trustFn();
    expect(trusts('198.51.100.10', 0)).toBe(true);
    expect(trusts('127.0.0.1', 0)).toBe(false);

    expect(trustProxySetting('2')).toBe(2);
    expect(trustProxySetting(undefined)).toBe('loopback, linklocal, uniquelocal');
    expect(() => trustProxySetting('true')).toThrow(/TRUST_PROXY/);
    expect(() => trustProxySetting('*')).toThrow(/TRUST_PROXY/);
  });
});
