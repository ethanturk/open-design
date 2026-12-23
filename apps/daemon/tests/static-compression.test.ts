// Static web-UI mount compression (plan 001).
//
// The daemon serves the built web UI through `express.static`; the
// `compression` middleware registered immediately before that mount must
// gzip responses for clients that accept it, and leave uncompressed
// responses intact otherwise. Raw `http.request` is used (not `fetch`)
// so the `Content-Encoding` header and the compressed body are observed
// exactly as sent on the wire.

import type { Server } from 'node:http';
import http from 'node:http';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startServer } from '../src/server.js';

let server: Server;
let baseUrl: string;
let shutdown: (() => Promise<void> | void) | undefined;
let staticDir: string;
const CHUNK_BODY = `// compressible chunk fixture\nconst value = "open-design";\n`.repeat(200);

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
  staticDir = mkdtempSync(path.join(os.tmpdir(), 'od-static-compression-'));
  const chunkDir = path.join(staticDir, '_next', 'static', 'chunks');
  mkdirSync(chunkDir, { recursive: true });
  writeFileSync(path.join(chunkDir, 'test.js'), CHUNK_BODY);
  writeFileSync(path.join(staticDir, 'index.html'), '<!doctype html><div>compression fixture</div>');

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

describe('static web-UI mount compression', () => {
  it('gzips a large JS chunk when the client accepts gzip', async () => {
    const res = await rawGet('/_next/static/chunks/test.js', { 'accept-encoding': 'gzip' });
    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBe('gzip');
    expect(Number(res.headers['content-length']) || res.body.length).toBeLessThan(
      Buffer.byteLength(CHUNK_BODY) / 2,
    );
    expect(gunzipSync(res.body).toString()).toBe(CHUNK_BODY);
  });

  it('serves the full uncompressed body without Accept-Encoding', async () => {
    const res = await rawGet('/_next/static/chunks/test.js');
    expect(res.status).toBe(200);
    expect(res.headers['content-encoding']).toBeUndefined();
    expect(res.body.toString()).toBe(CHUNK_BODY);
  });
});