import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The deployment rules (pre-launch pass, ADR 0004, hardening-3) live in
 * config files, not code. These checks keep an edit from quietly breaking
 * one: they read the files as text, so no YAML or Caddyfile parser is
 * needed.
 */
const deploy = resolve(__dirname, '..', '..', '..', 'deploy');
const read = (path: string) => readFileSync(resolve(deploy, path), 'utf8');

const storeCompose = read('store/compose.yml');
const edgeCompose = read('edge/compose.yml');
const caddyfile = read('edge/Caddyfile');
// The local dry-run site routes like a real one, so it is held to the same rules.
const sites = [
  ...readdirSync(resolve(deploy, 'edge/sites')).map((f) => read(`edge/sites/${f}`)),
  ...readdirSync(resolve(deploy, 'local/sites')).map((f) => read(`local/sites/${f}`)),
];

describe('deploy configuration (pre-launch)', () => {
  it('publishes no port from a store: the API, storefront, admin, Postgres and Redis stay private', () => {
    expect(storeCompose).not.toMatch(/^\s*ports:/m);
    expect(edgeCompose).toMatch(/^\s*ports:/m);
  });

  it("keeps each store's Postgres and Redis on a network with no route out", () => {
    expect(storeCompose).toMatch(/networks:\s*\n\s*data:\s*\n\s*internal: true/);
    for (const service of ['postgres', 'redis']) {
      const block = storeCompose.split(`\n  ${service}:\n`)[1]!.split(/\n {2}\w/)[0]!;
      expect(block).toContain('networks: [data]');
    }
  });

  it('names the edge network per store, so stores never share one', () => {
    expect(storeCompose).toContain('name: ${STORE_ID}-edge');
  });

  it('Caddy overwrites a client-sent X-Forwarded-For and trusts no proxy before it', () => {
    expect(caddyfile).toContain('header_up X-Forwarded-For {remote_host}');
    expect(caddyfile).not.toMatch(/^\s*trusted_proxies/m);
    for (const site of sites) {
      const proxies = site.match(/reverse_proxy [^{]+\{[^}]*\}/g) ?? [];
      expect(proxies.length).toBeGreaterThan(0);
      for (const block of proxies) expect(block).toContain('import upstream_headers');
    }
  });

  it('redacts order-status tokens in the access log (the Caddy pattern, checked here)', () => {
    const line = caddyfile.split('\n').find((l) => l.includes('request>uri regexp'))!;
    const [, pattern, replacement] = /regexp (\S+) (\S+)/.exec(line)!;
    const re = new RegExp(pattern!);
    const apply = (uri: string) => uri.replace(re, replacement!.replace('${1}', '$1'));
    expect(apply('/orders/status/ord_1/s3cret?x=1')).toBe('/orders/status/ord_1/[redacted]?x=1');
    expect(apply('/api/v1/order-status/ord_1/s3cret')).toBe(
      '/api/v1/order-status/ord_1/[redacted]',
    );
    expect(apply('/products/wheel')).toBe('/products/wheel');
  });

  it('sends webhooks and the GMC fetch straight to the API, everything else to the storefront', () => {
    for (const site of sites) {
      expect(site).toMatch(/@api path [^\n]*\/api\/v1\/webhooks\/\*/);
      expect(site).toMatch(/@api path [^\n]*\/api\/v1\/feeds\/gmc\.xml/);
    }
  });

  it('builds DATABASE_URL and REDIS_URL from the store’s own containers', () => {
    expect(storeCompose).toContain('@postgres:5432/${POSTGRES_DB}');
    expect(storeCompose).toContain('@redis:6379/0');
  });

  it('bakes the in-project API address into the storefront proxy (local dry run, 2026-12-06)', () => {
    // next.config.ts fixes the rewrite destination at build time. Turbo runs
    // tasks in strict env mode and drops any variable a task does not
    // declare, so without `env: ["API_URL"]` the image proxied every shopper
    // call (cart, checkout, account) to localhost:4000 and failed.
    const dockerfile = read('Dockerfile');
    const env = dockerfile.indexOf('API_URL=http://api:4000');
    expect(env).toBeGreaterThan(-1);
    expect(env).toBeLessThan(dockerfile.indexOf('RUN pnpm build'));
    const turbo = JSON.parse(readFileSync(resolve(deploy, '..', 'turbo.json'), 'utf8')) as {
      tasks: { build: { env?: string[] } };
    };
    expect(turbo.tasks.build.env).toContain('API_URL');
  });

  it('keeps the local dry-run overrides out of a real release', () => {
    // The store override adds S3 only; it must not open a port either.
    expect(read('local/store.override.yml')).not.toMatch(/^\s*ports:/m);
    // The scripts add an override only when DEPLOY_COMPOSE_EXTRA names one.
    const lib = read('scripts/lib.sh');
    expect(lib).toContain('${DEPLOY_COMPOSE_EXTRA:-}');
    for (const script of ['release.sh', 'backup.sh', 'restore.sh', 'restore-check.sh']) {
      expect(read(`scripts/${script}`)).not.toContain('deploy/local');
    }
  });

  it('release.sh is parsed whole before it checks out the ref it rewrites itself with', () => {
    const release = read('scripts/release.sh');
    const main = release.indexOf('main() {');
    expect(main).toBeGreaterThan(-1);
    expect(release.indexOf('git checkout --quiet')).toBeGreaterThan(main);
    expect(release.trimEnd().endsWith('main "$@"\nexit')).toBe(true);
  });

  it("restore.sh refuses a dump with no store identity as well as another store's", () => {
    const restore = read('scripts/restore.sh');
    expect(restore).toContain('[[ -z "$dump_store" ]]');
    expect(restore).toContain('[[ "$dump_store" != "$STORE" ]]');
    // Both checks come before anything is stopped or replaced.
    expect(restore.indexOf('-z "$dump_store"')).toBeLessThan(restore.indexOf('stop api'));
  });
});
