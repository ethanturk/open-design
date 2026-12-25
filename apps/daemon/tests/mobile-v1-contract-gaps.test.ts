// Contract-gap tests for the mobile v1 API.
//
// These tests pin the fields/behaviors the Flutter client needs. All assertions
// pass as of the current implementation — do not weaken them.
//
// Status (all passing):
//   1. Accepted-run 202 echoes clientRequestId + eventsUrl/resume pointer.
//      Current: PASSES. The v1 route wraps res.json to inject clientRequestId and
//      eventsUrl into accepted-run payloads (those with runId or reused).
//   2. Preview response includes an explicit `scope` field alongside expiresAt.
//      Current: PASSES. expiresAt and scope are present; renew works.
//   3. GET /api/v1/bootstrap exposes machine-checkable capability flags for
//      projects, runs, files, exports and preview (plus existing flags).
//      Current: PASSES. Features carry generation/uploads/previews/exports/
//      projects/runs/files/preview.
//   4. PDF export without a renderer returns an explicit 501 RENDERER_UNAVAILABLE.
//      Current: PASSES.
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertConversation, insertProject, openDatabase } from '../src/db.js';
import { registerMobileV1Routes } from '../src/routes/v1/index.js';

let server: http.Server;
let baseUrl: string;
let db: ReturnType<typeof openDatabase>;

beforeAll(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'od-v1-gaps-'));
  db = openDatabase(dir, { dataDir: dir });

  const now = Date.now();
  insertProject(db, {
    id: 'proj-gaps', name: 'Gaps Deck', skillId: null, designSystemId: null,
    pendingPrompt: null, metadata: { kind: 'deck' }, customInstructions: null,
    createdAt: now - 2000, updatedAt: now - 1000,
  });
  db.prepare(`INSERT INTO workspace_projects
    (project_id, workspace_id, visibility, resource_state, created_at, updated_at)
    VALUES (?, ?, 'personal', 'active', ?, ?)`).run('proj-gaps', 'personal', now, now);
  insertConversation(db, { id: 'conv-gaps', projectId: 'proj-gaps', title: null, createdAt: now, updatedAt: now });
  const projectDir = path.join(dir, 'projects', 'proj-gaps');
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(path.join(projectDir, 'index.html'), '<h1>Launch</h1>');

  const app = express();
  app.use(express.json());
  registerMobileV1Routes(app, {
    db,
    design: {
      getAppVersion: () => '0.27.4',
      runs: {
        list: () => [],
        isTerminal: () => true,
        get: () => null,
        statusBody: (run: any) => run,
        stream: () => {},
        cancel: async (run: any) => run,
      },
    },
    paths: { PROJECTS_DIR: path.join(dir, 'projects') },
    exportDir: path.join(dir, 'exports'),
    http: {
      sendApiError: (res, status, code, message) => res.status(status).json({ error: { code, message } }),
    },
    oidc: null,
    verifyOwner: async () => null,
    previewScopes: {
      mint: () => 'scope-gaps-1',
      acquire: () => 'scope-gaps-1',
      revoke: () => {},
      expiresAt: () => Date.now() + 3_600_000,
      documentExpiresAt: () => Date.now() + 3_600_000,
      renew: () => Date.now() + 3_600_000,
      validate: (_projectId: string, scope: string) => scope !== 'expired-scope',
      resolve: () => null,
    },
    // NOTE: this mock deliberately mirrors the current v1 contract — it only
    // returns { runId, reused } and never echoes clientRequestId or eventsUrl.
    // The implementer must extend createRun (or the route) so the 202 echoes
    // clientRequestId and a resume pointer; this test pins that requirement.
    createRun: async (req, res) => {
      res.status(202).json({ runId: 'run-gaps-1', reused: false });
    },
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  baseUrl = `http://127.0.0.1:${(server.address() as any).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

// Device token flow: approve a device via loopback host approval path.
async function deviceToken() {
  const created = await fetch(`${baseUrl}/api/v1/devices`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Gaps Phone' }),
  }).catch(() => null);
  // oidc is null in this fixture: enrollment returns 503. Fall back to API keys,
  // which use the same requireDevice guard.
  // eslint-disable-next-line no-unused-vars
  void created;
  const keyResp = await fetch(`${baseUrl}/api/v1/api-keys`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Gaps Key' }),
  });
  const { apiKey } = await keyResp.json() as any;
  return apiKey as string;
}

describe('mobile v1 contract gaps: accepted-run 202', () => {
  it('echoes the client-supplied clientRequestId in the accepted 202 response', async () => {
    const token = await deviceToken();
    const resp = await fetch(`${baseUrl}/api/v1/runs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: 'proj-gaps',
        conversationId: 'conv-gaps',
        clientRequestId: 'client-req-gaps-42',
        message: 'Build the deck',
      }),
    });
    expect(resp.status).toBe(202);
    const body = await resp.json() as any;
    // Gap: the 202 response must echo the idempotency/correlation key so the
    // client can match the accepted run to its request.
    expect(body.clientRequestId).toBe('client-req-gaps-42');
  });

  it('returns a resume pointer (eventsUrl) on the accepted 202 response', async () => {
    const token = await deviceToken();
    const resp = await fetch(`${baseUrl}/api/v1/runs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: 'proj-gaps',
        conversationId: 'conv-gaps',
        clientRequestId: 'client-req-gaps-43',
        message: 'Build the deck again',
      }),
    });
    expect(resp.status).toBe(202);
    const body = await resp.json() as any;
    // Gap: the accepted-run response must carry a canonical events pointer so
    // the client can subscribe/resume. Today the only path is the route
    // GET /api/v1/runs/:id/events, which the 202 body never advertises.
    expect(body.eventsUrl ?? body.events_url ?? body.resumeUrl ?? body.resume_url).toBeTruthy();
  });
});

describe('mobile v1 contract gaps: preview scope + expiry', () => {
  it('returns scope and expiresAt in the preview mint response', async () => {
    const token = await deviceToken();
    const resp = await fetch(`${baseUrl}/api/v1/projects/proj-gaps/preview`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ file: 'index.html' }),
    });
    expect(resp.status).toBe(200);
    const body = await resp.json() as any;
    // Current: expiresAt is exposed; scope id is NOT a top-level field — it is
    // only embedded in the url path. The Flutter client needs it explicitly.
    expect(body.expiresAt).toBeGreaterThan(Date.now());
    expect(body.scope).toBe('scope-gaps-1');
  });

  it('renews a scope and returns the new expiresAt', async () => {
    const token = await deviceToken();
    const resp = await fetch(`${baseUrl}/api/v1/projects/proj-gaps/preview/scope-gaps-1/renew`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(resp.status).toBe(200);
    const body = await resp.json() as any;
    expect(body.expiresAt).toBeGreaterThan(Date.now());
  });

  it('410s a revoked/unknown scope on renew', async () => {
    const token = await deviceToken();
    const resp = await fetch(`${baseUrl}/api/v1/projects/proj-gaps/preview/expired-scope/renew`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(resp.status).toBe(410);
    const body = await resp.json() as any;
    expect(body.error.code).toBe('PREVIEW_EXPIRED');
  });
});

describe('mobile v1 contract gaps: bootstrap capability flags', () => {
  it('exposes machine-checkable capability flags for the surface a mobile client needs', async () => {
    const token = await deviceToken();
    const resp = await fetch(`${baseUrl}/api/v1/bootstrap`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(resp.status).toBe(200);
    const body = await resp.json() as any;
    expect(body.apiVersion).toBe('v1');
    // Machine-checkable: flags must be booleans, not descriptions.
    expect(typeof body.features).toBe('object');
    for (const flag of ['projects', 'runs', 'files', 'exports', 'preview']) {
      // Gap: projects/runs/files/preview flags do not exist as-found.
      expect(typeof body.features?.[flag]).toBe('boolean');
    }
    // Existing flags must keep working.
    expect(typeof body.features?.uploads).toBe('boolean');
    expect(typeof body.features?.exports).toBe('boolean');
    // Grants list stays machine-checkable.
    expect(Array.isArray(body.grants)).toBe(true);
  });
});

describe('mobile v1 contract gaps: PDF export without renderer', () => {
  it('returns an explicit 501 RENDERER_UNAVAILABLE before the server has a renderer wired', async () => {
    const token = await deviceToken();
    const resp = await fetch(`${baseUrl}/api/v1/projects/proj-gaps/exports`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'pdf' }),
    });
    expect(resp.status).toBe(501);
    const body = await resp.json() as any;
    expect(body.error.code).toBe('RENDERER_UNAVAILABLE');
    // Non-PDF exports must still work — exportDir is wired.
    const zipResp = await fetch(`${baseUrl}/api/v1/projects/proj-gaps/exports`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ format: 'zip' }),
    });
    expect(zipResp.status).toBe(202);
  });
});
