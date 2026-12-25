// Focused test for the LAN key-management bug: requireHostOrLocal must be
// pure (no side-effecting 403 from requireHostApproval) so that same-origin
// browser requests from a LAN deployment (Origin host == Host header, private
// RFC1918 address) are allowed through.
//
// Uses the REAL isLocalSameOrigin implementation and a REAL opened database
// so the assertions exercise the actual origin/host validation logic. Tests
// invoke the route through the real express app with a mocked socket so a
// non-loopback peer can be simulated deterministically (a loopback socket can
// never be non-loopback).
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openDatabase } from '../src/db.js';
import { isLocalSameOrigin } from '../src/origin-validation.js';
import { registerMobileV1Routes } from '../src/routes/v1/index.js';

let app: express.Express;
let db: ReturnType<typeof openDatabase>;
let dir: string;

const PORT = 7456;

function installFreshEnv() {
  // Pin the port-independent env so isLocalSameOrigin is deterministic.
  delete process.env.OD_WEB_PORT;
  delete process.env.OD_BIND_HOST;
  delete process.env.OD_ALLOWED_ORIGINS;
  delete process.env.OD_API_TOKEN;
}

beforeAll(() => {
  installFreshEnv();
  dir = mkdtempSync(path.join(tmpdir(), 'od-lan-key-'));
  mkdirSync(path.join(dir, 'projects'), { recursive: true });
  db = openDatabase(dir, { dataDir: dir });

  app = express();
  const resolvedPortRef = { current: PORT };
  registerMobileV1Routes(app, {
    db,
    design: {
      getAppVersion: () => '0.27.4',
      runs: { list: () => [], isTerminal: () => true },
    },
    paths: { PROJECTS_DIR: path.join(dir, 'projects') },
    http: {
      sendApiError: (res, status, code, message) => res.status(status).json({ error: { code, message } }),
      isLocalSameOrigin,
      resolvedPortRef,
    },
    oidc: null,
    verifyOwner: async () => null,
  });
});

afterAll(() => {
  delete process.env.OD_API_TOKEN;
});

interface MockExchange {
  statusCode: number;
  errorCode: string | null;
  body: any;
}

function dispatchGet(headers: Record<string, string>, remoteAddress: string): Promise<MockExchange> {
  return new Promise((resolve) => {
    const headerStore: Record<string, string> = {};
    const req: any = {
      method: 'GET',
      url: '/api/v1/api-keys',
      headers: { ...headers },
      socket: { remoteAddress },
      connection: { remoteAddress },
    };
    const res: any = {
      headersSent: false,
      statusCode: 200,
      body: undefined,
      status(code: number) { this.statusCode = code; return this; },
      json(payload: any) { this.headersSent = true; this.body = payload; return this; },
      send(payload: any) { this.headersSent = true; this.body = payload; return this; },
      getHeader(k: string) { return headerStore[String(k).toLowerCase()]; },
      setHeader(k: string, v: string) { headerStore[String(k).toLowerCase()] = v; return this; },
      removeHeader(k: string) { delete headerStore[String(k).toLowerCase()]; return this; },
      getHeaderNames() { return Object.keys(headerStore); },
      set(k: string, v: string) { headerStore[String(k).toLowerCase()] = v; return this; },
      get(k: string) { return headerStore[String(k).toLowerCase()]; },
      writeHead(code: number) { this.statusCode = code; return this; },
      end() { this.headersSent = true; return this; },
      type() { return this; },
    };
    try {
      app.handle(req, res);
    } catch (e: any) {
      return resolve({ statusCode: 500, errorCode: 'UNEXPECTED_THROW', body: e?.message ?? String(e) });
    }
    setTimeout(() => {
      const errorCode = res.body?.error?.code ?? null;
      resolve({ statusCode: res.statusCode, errorCode, body: res.body });
    }, 20);
  });
}

describe('requireHostOrLocal LAN origin handling', () => {
  it('allows a same-origin browser request from a private LAN host', async () => {
    const { statusCode, body } = await dispatchGet(
      { host: '192.168.10.5:7456', origin: 'http://192.168.10.5:7456' },
      '192.168.10.5',
    );
    expect(statusCode).toBe(200);
    expect(body).toHaveProperty('items');
  });

  it('allows a loopback request (regression)', async () => {
    const { statusCode } = await dispatchGet(
      { host: '127.0.0.1:7456' },
      '127.0.0.1',
    );
    expect(statusCode).toBe(200);
  });

  it('rejects a same-origin request whose origin does not match the Host (spoofing regression)', async () => {
    const { statusCode, errorCode } = await dispatchGet(
      { host: '192.168.10.6:7456', origin: 'http://192.168.10.5:7456' },
      '192.168.10.6',
    );
    expect(statusCode).toBe(403);
    expect(errorCode).toBe('HOST_APPROVAL_REQUIRED');
  });

  it('rejects a request with no Origin or Host headers (regression)', async () => {
    const { statusCode, errorCode } = await dispatchGet({}, '192.168.10.5');
    expect(statusCode).toBe(403);
    expect(errorCode).toBe('HOST_APPROVAL_REQUIRED');
  });

  it('rejects a request with matching Origin but a public hostname', async () => {
    const { statusCode, errorCode } = await dispatchGet(
      { host: 'example.com:7456', origin: 'http://example.com:7456' },
      '192.168.10.5',
    );
    expect(statusCode).toBe(403);
    expect(errorCode).toBe('HOST_APPROVAL_REQUIRED');
  });

  it('allows a matching daemon API token even from a non-loopback LAN peer', async () => {
    const token = 'tok-lan-test-1234';
    process.env.OD_API_TOKEN = token;
    try {
      const { statusCode } = await dispatchGet(
        {
          host: '192.168.10.5:7456',
          origin: 'http://192.168.10.5:7456',
          authorization: `Bearer ${token}`,
        },
        '192.168.10.5',
      );
      expect(statusCode).toBe(200);
    } finally {
      delete process.env.OD_API_TOKEN;
    }
  });
});
