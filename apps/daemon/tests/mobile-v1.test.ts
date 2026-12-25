import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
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
  const projectDir = path.join(dir, 'projects', 'proj-personal');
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
    http: {
      sendApiError: (res, status, code, message) => res.status(status).json({ error: { code, message } }),
    },
    oidc: oidcConfig,
    verifyOwner: async (token) => (token === 'good-oidc' ? { sub: 'owner-1' } : null),
    previewScopes: {
      mint: () => 'scope-1',
      acquire: () => 'scope-1',
      revoke: () => {},
      expiresAt: () => Date.now() + 3_600_000,
      documentExpiresAt: () => Date.now() + 3_600_000,
      renew: () => Date.now() + 3_600_000,
      validate: (_projectId: string, scope: string) => scope !== 'expired-scope',
      resolve: () => null,
    },
    catalogs: {
      detectAgents: async () => [{ id: 'claude', name: 'Claude', available: true, path: '/usr/bin/claude', diagnostics: { probe: 'x' } }],
      listAllSkills: async () => [{ id: 'skill-1', title: 'Skill One', body: 'SECRET BODY', dir: '/host/skills' }],
      listAllDesignTemplates: async () => [],
      listAllDesignSystems: async () => [{ id: 'ds-1', title: 'Brand', body: 'SECRET', workspaceId: 'ws', provenance: { localCodeFiles: ['/x'] } }],
      listPromptTemplates: async () => [{ id: 'pt-1', title: 'Template', prompt: 'SECRET PROMPT' }],
      listInstalledPlugins: () => [{ id: 'pl-1', title: 'Plugin', fsPath: '/host/plug', resolvedSource: '/host/src' }],
    },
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

describe('mobile v1 Phase 2: catalogs, edits, previews', () => {
  it('serves catalogs without host-only fields', async () => {
    const { token } = await enrollAndApprove('Catalog Phone');
    const headers = { Authorization: `Bearer ${token}` };
    const agents = await (await fetch(`${baseUrl}/api/v1/agents`, { headers })).json() as any;
    expect(agents.items[0]).not.toHaveProperty('path');
    expect(agents.items[0]).not.toHaveProperty('diagnostics');
    const skills = await (await fetch(`${baseUrl}/api/v1/catalog/skills`, { headers })).json() as any;
    expect(skills.items[0]).not.toHaveProperty('body');
    expect(skills.items[0]).not.toHaveProperty('dir');
    expect(skills.items[0].hasBody).toBe(true);
    const systems = await (await fetch(`${baseUrl}/api/v1/catalog/design-systems`, { headers })).json() as any;
    expect(systems.items[0]).not.toHaveProperty('provenance');
    expect(systems.items[0]).not.toHaveProperty('body');
    expect(systems.items[0]).not.toHaveProperty('workspaceId');
    const templates = await (await fetch(`${baseUrl}/api/v1/catalog/design-templates`, { headers })).json() as any;
    expect(templates.items).toEqual([]);
    const plugins = await (await fetch(`${baseUrl}/api/v1/catalog/plugins`, { headers })).json() as any;
    expect(plugins.items[0]).not.toHaveProperty('fsPath');
    expect(plugins.items[0]).not.toHaveProperty('resolvedSource');
    const promptTemplates = await (await fetch(`${baseUrl}/api/v1/catalog/prompt-templates`, { headers })).json() as any;
    expect(promptTemplates.items[0]).not.toHaveProperty('prompt');
    const bad = await fetch(`${baseUrl}/api/v1/catalog/nope`, { headers });
    expect(bad.status).toBe(400);
  });

  it('renames a project but rejects metadata writes', async () => {
    const { token } = await enrollAndApprove('Edit Phone');
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const renamed = await fetch(`${baseUrl}/api/v1/projects/proj-personal`, {
      method: 'PATCH', headers, body: JSON.stringify({ name: 'Renamed Deck' }),
    });
    expect(renamed.status).toBe(200);
    expect((await renamed.json() as any).name).toBe('Renamed Deck');
    const bad = await fetch(`${baseUrl}/api/v1/projects/proj-personal`, {
      method: 'PATCH', headers, body: JSON.stringify({ metadata: { kind: 'x' } }),
    });
    expect(bad.status).toBe(400);
    const badSkill = await fetch(`${baseUrl}/api/v1/projects/proj-personal`, {
      method: 'PATCH', headers, body: JSON.stringify({ skillId: 'skill-1' }),
    });
    expect(badSkill.status).toBe(400);
    const prompt = await fetch(`${baseUrl}/api/v1/projects/proj-personal`, {
      method: 'PATCH', headers, body: JSON.stringify({ pendingPrompt: 'Draft a deck' }),
    });
    expect(prompt.status).toBe(200);
    expect((await prompt.json() as any).pendingPrompt).toBe('Draft a deck');
  });

  it('creates empty conversations only', async () => {
    const { token } = await enrollAndApprove('Conv Phone');
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const created = await fetch(`${baseUrl}/api/v1/projects/proj-personal/conversations`, {
      method: 'POST', headers, body: JSON.stringify({ sessionMode: 'chat' }),
    });
    expect(created.status).toBe(201);
    expect((await created.json() as any).sessionMode).toBe('chat');
    const fork = await fetch(`${baseUrl}/api/v1/projects/proj-personal/conversations`, {
      method: 'POST', headers, body: JSON.stringify({ seedFromConversationId: 'conv-1' }),
    });
    expect(fork.status).toBe(400);
    const forkAfter = await fetch(`${baseUrl}/api/v1/projects/proj-personal/conversations`, {
      method: 'POST', headers, body: JSON.stringify({ forkAfterMessageId: 'msg-1' }),
    });
    expect(forkAfter.status).toBe(400);
    const seeded = await fetch(`${baseUrl}/api/v1/projects/proj-personal/conversations`, {
      method: 'POST', headers, body: JSON.stringify({ seedMessages: [{ role: 'user', content: 'forged' }] }),
    });
    expect(seeded.status).toBe(400);
  });

  it('mints a preview scope for an existing file and rejects stale revisions', async () => {
    const { token } = await enrollAndApprove('Preview Phone');
    const headers = { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' };
    const minted = await fetch(`${baseUrl}/api/v1/projects/proj-personal/preview`, {
      method: 'POST', headers, body: JSON.stringify({ file: 'index.html' }),
    });
    expect(minted.status).toBe(200);
    const body = await minted.json() as any;
    expect(body.url).toContain('/api/projects/proj-personal/preview/scope-1/');
    expect(body.opaqueOrigin).toBe(true);
    const stale = await fetch(`${baseUrl}/api/v1/projects/proj-personal/preview`, {
      method: 'POST', headers, body: JSON.stringify({ file: 'index.html', revision: 1 }),
    });
    expect(stale.status).toBe(409);
    const missing = await fetch(`${baseUrl}/api/v1/projects/proj-personal/preview`, {
      method: 'POST', headers, body: JSON.stringify({ file: 'nope.html' }),
    });
    expect(missing.status).toBe(404);
  });

  it('returns empty artifact refs for a known message', async () => {
    const { token } = await enrollAndApprove('Artifact Phone');
    const resp = await fetch(
      `${baseUrl}/api/v1/projects/proj-personal/conversations/conv-1/messages/msg-1/artifacts`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(resp.status).toBe(200);
    expect((await resp.json() as any).items).toEqual([]);
    const wrongProject = await fetch(
      `${baseUrl}/api/v1/projects/proj-team/conversations/conv-1/messages/msg-1/artifacts`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(wrongProject.status).toBe(404);
    const unknownMessage = await fetch(
      `${baseUrl}/api/v1/projects/proj-personal/conversations/conv-1/messages/nope/artifacts`,
      { headers: { Authorization: `Bearer ${token}` } },
    );
    expect(unknownMessage.status).toBe(404);
  });

  it('renews a valid preview scope and 410s an expired one', async () => {
    const { token } = await enrollAndApprove('Renew Phone');
    const headers = { Authorization: `Bearer ${token}` };
    const renewed = await fetch(`${baseUrl}/api/v1/projects/proj-personal/preview/scope-1/renew`, {
      method: 'POST', headers,
    });
    expect(renewed.status).toBe(200);
    expect((await renewed.json() as any).expiresAt).toBeGreaterThan(Date.now());
    const expired = await fetch(`${baseUrl}/api/v1/projects/proj-personal/preview/expired-scope/renew`, {
      method: 'POST', headers,
    });
    expect(expired.status).toBe(410);
  });

  it('requires a device token on the new Phase 2 routes', async () => {
    expect((await fetch(`${baseUrl}/api/v1/agents`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/v1/catalog/skills`)).status).toBe(401);
    expect((await fetch(`${baseUrl}/api/v1/projects/proj-personal/preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ file: 'index.html' }),
    })).status).toBe(401);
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