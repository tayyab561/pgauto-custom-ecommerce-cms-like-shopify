import { createServer, type Server } from 'node:http';
import type { CheckResult } from './common/readiness';

export interface WorkerReadiness {
  database: CheckResult;
  redis: CheckResult;
  /** Every BullMQ worker is running (not closed or crashed). */
  consumers: CheckResult;
}

/**
 * The worker has no HTTP API, so it serves two probes of its own on an
 * internal port (WORKER_HEALTH_PORT, default 4100; never published):
 *
 * - `GET /health`       — the process is alive.
 * - `GET /health/ready` — Postgres and Redis answer and every queue consumer
 *   is running; 503 otherwise. Docker's healthcheck and the deploy script
 *   use it.
 *
 * node:http rather than a framework: two fixed routes.
 */
export function startWorkerHealthServer(
  port: number,
  readiness: () => Promise<WorkerReadiness>,
): Promise<Server> {
  const server = createServer((req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (req.method !== 'GET') return send(405, { status: 'method not allowed' });
    const path = (req.url ?? '').split('?', 1)[0];
    if (path === '/health') return send(200, { status: 'ok' });
    if (path === '/health/ready') {
      readiness()
        .then((checks) => {
          const ok = Object.values(checks).every((c) => c === 'ok');
          send(ok ? 200 : 503, { status: ok ? 'ok' : 'unavailable', checks });
        })
        .catch(() => send(503, { status: 'unavailable' }));
      return;
    }
    send(404, { status: 'not found' });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, () => resolve(server));
  });
}
