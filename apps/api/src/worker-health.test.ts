import { afterEach, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { startWorkerHealthServer, type WorkerReadiness } from './worker-health';

let server: Server | undefined;
afterEach(() => new Promise<void>((done) => (server ? server.close(() => done()) : done())));

async function start(readiness: () => Promise<WorkerReadiness>): Promise<string> {
  server = await startWorkerHealthServer(0, readiness);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const allOk: WorkerReadiness = { database: 'ok', redis: 'ok', consumers: 'ok' };

describe('worker health server', () => {
  it('answers liveness without running the checks', async () => {
    let ran = false;
    const base = await start(async () => {
      ran = true;
      return allOk;
    });
    const res = await fetch(`${base}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    expect(ran).toBe(false);
  });

  it('is ready only when every check is ok', async () => {
    const base = await start(async () => allOk);
    const res = await fetch(`${base}/health/ready`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok', checks: allOk });
  });

  it('is 503 when a queue consumer stopped', async () => {
    const base = await start(async () => ({ ...allOk, consumers: 'down' }));
    const res = await fetch(`${base}/health/ready`);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({
      status: 'unavailable',
      checks: { consumers: 'down' },
    });
  });

  it('is 503 (with no error text) when the check itself throws', async () => {
    const base = await start(async () => {
      throw new Error('secret detail');
    });
    const res = await fetch(`${base}/health/ready`);
    expect(res.status).toBe(503);
    expect(await res.text()).not.toContain('secret');
  });

  it('serves nothing else', async () => {
    const base = await start(async () => allOk);
    expect((await fetch(`${base}/metrics`)).status).toBe(404);
    expect((await fetch(`${base}/health`, { method: 'POST' })).status).toBe(405);
  });
});
