// Static web-UI cache policy (plan 002).
//
// `/_next/static/*` assets are content-hashed by Next.js, so the daemon
// serves them with `immutable, max-age=31536000`. Everything else (HTML,
// public assets) keeps revalidating with `max-age=0`. Raw `http.request`
// is used so headers are observed exactly as sent on the wire.

import type { Server } from 'node:http';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from '../src/server.js';

let server: Server;
let baseUrl: string;
let shutdown: (() => Promise<void> | void) | undefined;
let staticDir: string;

function rawGet(pathname: string, headers: Record<string, string> = {}) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>(
    (resolve, reject) => {
      const url = new URL(baseUrl);
      const req = http.request(
        { hostname: url.hostname, port: Number(url.port), path: pathname, headers },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
          );
        },
      );
      req.on('error', reject);
      req.end();
    },
  );
}

beforeAll(async () => {
  staticDir = mkdtempSync(path.join(os.tmpdir(), 'od-static-cache-'));
  const chunkDir = path.join(staticDir, '_next', 'static', 'chunks');
  mkdirSync(chunkDir, { recursive: true });
  writeFileSync(path.join(chunkDir, 'test.js'), 'const cachePolicyFixture = true;\n');
  writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><div>cache policy fixture</div>');

  const started = (await startServer({
    port: 0,
    host: '127.0.0.1',
    returnServer: true,
    staticDir,
  })) as { url: string; server: Server; shutdown?: () => Promise<void> | void };
  baseUrl = started.url;
  server = started.server;
  shutdown = started.shutdown;
});

afterAll(async () => {
  await Promise.resolve(shutdown?.());
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(staticDir, { force: true, recursive: true });
});

describe('static web-UI cache policy', () => {
  it('serves content-hashed chunks immutably for one year', async () => {
    const res = await rawGet('/_next/static/chunks/test.js');
    expect(res.status).toBe(200);
    const cacheControl = String(res.headers['cache-control'] ?? '');
    expect(cacheControl).toContain('immutable');
    expect(cacheControl).toContain('max-age=31536000');
  });

  it('does not mark HTML immutable', async () => {
    const res = await rawGet('/');
    expect(res.status).toBe(200);
    const cacheControl = String(res.headers['cache-control'] ?? '');
    expect(cacheControl).not.toContain('immutable');
    expect(cacheControl).toContain('max-age=0');
  });

  it('still returns 304 for a matching If-None-Match on hashed chunks', async () => {
    const first = await rawGet('/_next/static/chunks/test.js');
    const etag = first.headers.etag;
    expect(etag).toBeTruthy();
    const second = await rawGet('/_next/static/chunks/test.js', { 'if-none-match': String(etag) });
    expect(second.status).toBe(304);
  });
});