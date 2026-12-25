import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type http from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { insertConversation, insertProject, openDatabase } from '../src/db.js';
import { registerMobileV1Routes } from '../src/routes/v1/index.js';
import { verifyOidcOwner } from '../src/http/mobile-auth.js';

let server: http.Server;
let baseUrl: string;
let db: ReturnType<typeof openDatabase>;
let capturedRunBody: any = null;

const oidcConfig = {
  issuer: 'https://auth.example.test/application/o/open-design/',
  clientId: 'mobile-client',
  clientSecret: 'test-secret',
  ownerSub: 'owner-1',
  introspectionUrl: 'https://auth.example.test/token/introspect/',
};

beforeAll(async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'od-v1-'));
  db = openDatabase(dir, { dataDir: dir });

  const now = Date.now();
  insertProject(db, {
    id: 'proj-personal', name: 'Personal Deck', skillId: null, designSystemId: null,
    pendingPrompt: null, metadata: { kind: 'deck' }, customInstructions: null,
    createdAt: now - 2000, updatedAt: now - 1000,
  });
  insertProject(db, {
    id: 'proj-team', name: 'Team Secret', skillId: null, designSystemId: null,
    pendingPrompt: null, metadata: { kind: 'deck' }, customInstructions: null,
    createdAt: now - 3000, updatedAt: now - 500,
  });
  db.prepare(`INSERT INTO workspace_projects
    (project_id, workspace_id, visibility, resource_state, created_at, updated_at)
    VALUES (?, ?, 'team', 'active', ?, ?)`).run('proj-team', 'ws-1', now, now);
  insertConversation(db, { id: 'conv-1', projectId: 'proj-personal', title: null, createdAt: now, updatedAt: now });
  db.prepare(`INSERT INTO messages
    (id, conversation_id, role, content, agent_id, run_id, run_status, created_at, position)
    VALUES (?, ?, 'user', ?, NULL, NULL, NULL, ?, 0)`)
    .run('msg-1', 'conv-1', 'Make a deck about launch', now);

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
    http: {
      sendApiError: (res, status, code, message) => res.status(status).json({ error: { code, message } }),
    },
    oidc: oidcConfig,
    verifyOwner: async (token) => (token === 'good-oidc' ? { sub: 'owner-1' } : null),
    createRun: async (req, res) => {
      capturedRunBody = req.body;
      res.status(202).json({ runId: 'run-1', reused: false });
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

async function enrollAndApprove(label = 'Phone') {
  const created = await fetch(`${baseUrl}/api/v1/devices`, {
    method: 'POST',
    headers: { Authorization: 'Bearer good-oidc', 'Content-Type': 'application/json' },
    body: JSON.stringify({ label }),
  });
  expect(created.status).toBe(201);
  const pending = await created.json() as any;
  const approved = await fetch(`${baseUrl}/api/v1/devices/${pending.id}/approve`, { method: 'POST' });
  expect(approved.status).toBe(200);
  const polled = await fetch(`${baseUrl}/api/v1/devices/${pending.id}`, {
    headers: { Authorization: 'Bearer good-oidc' },
  });
  const body = await polled.json() as any;
  return { id: pending.id, token: body.deviceToken as string };
}

describe('mobile v1 auth and enrollment', () => {
  it('rejects unauthenticated data requests', async () => {
    const resp = await fetch(`${baseUrl}/api/v1/bootstrap`);
    expect(resp.status).toBe(401);
  });

  it('issues a device token once, after host approval', async () => {
    const created = await fetch(`${baseUrl}/api/v1/devices`, {
      method: 'POST',
      headers: { Authorization: 'Bearer good-oidc', 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Tablet' }),
    });
    const pending = await created.json() as any;
    expect(pending.status).toBe('pending');
    expect(pending.comparisonCode).toHaveLength(6);

    const before = await (await fetch(`${baseUrl}/api/v1/devices/${pending.id}`, {
      headers: { Authorization: 'Bearer good-oidc' },
    })).json() as any;
    expect(before.deviceToken).toBeUndefined();

    await fetch(`${baseUrl}/api/v1/devices/${pending.id}/approve`, { method: 'POST' });
    const first = await (await fetch(`${baseUrl}/api/v1/devices/${pending.id}`, {
      headers: { Authorization: 'Bearer good-oidc' },
    })).json() as any;
    expect(first.deviceToken).toMatch(/^odm_/);
    const second = await (await fetch(`${baseUrl}/api/v1/devices/${pending.id}`, {
      headers: { Authorization: 'Bearer good-oidc' },
    })).json() as any;
    expect(second.deviceToken).toBeUndefined();
  });

  it('rejects enrollment for a non-owner token', async () => {
    const resp = await fetch(`${baseUrl}/api/v1/devices`, {
      method: 'POST',
      headers: { Authorization: 'Bearer bad-oidc', 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Nope' }),
    });
    expect(resp.status).toBe(401);
  });
});

describe('mobile v1 data routes', () => {
  it('serves bootstrap, personal projects only, and transcripts', async () => {
    const { token } = await enrollAndApprove();
    const headers = { Authorization: `Bearer ${token}` };

    const bootstrap = await (await fetch(`${baseUrl}/api/v1/bootstrap`, { headers })).json() as any;
    expect(bootstrap.apiVersion).toBe('v1');
    expect(bootstrap.grants).toContain('projects:read');

    const projects = await (await fetch(`${baseUrl}/api/v1/projects`, { headers })).json() as any;
    expect(projects.items.map((p: any) => p.id)).toEqual(['proj-personal']);

    const messages = await (await fetch(
      `${baseUrl}/api/v1/projects/proj-personal/conversations/conv-1/messages`, { headers })).json() as any;
    expect(messages.items).toHaveLength(1);
    expect(messages.items[0].content).toBe('Make a deck about launch');
    expect(messages.items[0]).not.toHaveProperty('eventsJson');
  });

  it('creates a project with a seeded conversation', async () => {
    const { token } = await enrollAndApprove('Phone 2');
    const resp = await fetch(`${baseUrl}/api/v1/projects`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Phone Project', kind: 'prototype' }),
    });
    expect(resp.status).toBe(201);
    const body = await resp.json() as any;
    expect(body.name).toBe('Phone Project');
    expect(body.conversationId).toBeTruthy();
  });

  it('translates run creation to the legacy body', async () => {
    const { token } = await enrollAndApprove('Phone 3');
    const resp = await fetch(`${baseUrl}/api/v1/runs`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: 'proj-personal',
        conversationId: 'conv-1',
        clientRequestId: 'req-1',
        message: 'Revise slide 2',
        attachmentIds: ['photo.jpg'],
      }),
    });
    expect(resp.status).toBe(202);
    expect(capturedRunBody.attachments).toEqual(['photo.jpg']);
    expect(capturedRunBody.message).toBe('Revise slide 2');
  });

  it('revoking a device invalidates its token', async () => {
    const { id, token } = await enrollAndApprove('Doomed');
    const del = await fetch(`${baseUrl}/api/v1/devices/${id}`, { method: 'DELETE' });
    expect(del.status).toBe(200);
    const resp = await fetch(`${baseUrl}/api/v1/bootstrap`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(resp.status).toBe(401);
  });
});

describe('verifyOidcOwner', () => {
  it('accepts only the pinned owner with an active token', async () => {
    const fakeFetch = async (_url: any, _init: any) => new Response(
      JSON.stringify({ active: true, sub: 'owner-1', aud: ['mobile-client'], exp: 9999999999 }),
      { status: 200 },
    );
    await expect(verifyOidcOwner(oidcConfig, 'token', fakeFetch as any))
      .resolves.toEqual({ sub: 'owner-1' });

    const wrongSub = async () => new Response(
      JSON.stringify({ active: true, sub: 'someone-else', exp: 9999999999 }), { status: 200 });
    await expect(verifyOidcOwner(oidcConfig, 'token', wrongSub as any)).resolves.toBeNull();

    const inactive = async () => new Response(JSON.stringify({ active: false }), { status: 200 });
    await expect(verifyOidcOwner(oidcConfig, 'token', inactive as any)).resolves.toBeNull();
  });
});