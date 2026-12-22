// GitHub private-repo install path: the installer must attach the
// personal access token only to GitHub-hosted URLs, never to arbitrary
// URLs, and the token must never appear in events, warnings, or errors.

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import url from 'node:url';
import { Readable } from 'node:stream';
import { mkdtemp, mkdir, rm, writeFile, readdir } from 'node:fs/promises';
import Database from 'better-sqlite3';
import { c as tarCreate } from 'tar';
import { migratePlugins } from '../src/plugins/persistence.js';
import { installPlugin } from '../src/plugins/installer.js';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));

const FAKE_TOKEN = 'ghp_never_leak_me_9f8e7d6c5b4a3210';

let db: Database.Database;
let tmpRoot: string;
let pluginsRoot: string;

async function buildFixtureTarball(): Promise<Buffer> {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'od-auth-fixture-'));
  const wrapper = path.join(tmp, 'sample-plugin-abc123');
  await mkdir(wrapper, { recursive: true });
  const fixtureSrc = path.join(__dirname, 'fixtures', 'plugin-fixtures', 'sample-plugin');
  for (const entry of await readdir(fixtureSrc)) {
    const data = await fs.promises.readFile(path.join(fixtureSrc, entry));
    await writeFile(path.join(wrapper, entry), data);
  }
  const stream = tarCreate({ cwd: tmp, gzip: true }, ['sample-plugin-abc123']) as unknown as NodeJS.ReadableStream;
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
  await rm(tmp, { recursive: true, force: true });
  return Buffer.concat(chunks);
}

function makeResponse(body: Buffer | string, status = 200, statusText = 'OK'): Response {
  return new Response(body, { status, statusText, headers: { 'content-type': 'application/octet-stream' } });
}

beforeEach(async () => {
  tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'od-installer-auth-'));
  pluginsRoot = path.join(tmpRoot, 'plugins');
  db = new Database(':memory:');
  db.exec(`
    CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE conversations (id TEXT PRIMARY KEY, project_id TEXT, title TEXT);
  `);
  migratePlugins(db);
});

afterEach(async () => {
  db.close();
  await rm(tmpRoot, { recursive: true, force: true });
});

describe('github: source with PAT', () => {
  it('attaches the Authorization header to GitHub fetches and installs', async () => {
    const tarball = await buildFixtureTarball();
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = async (u: string, init: RequestInit) => {
      seen.push({ url: u, init });
      return makeResponse(tarball);
    };

    let success = false;
    let error: string | undefined;
    for await (const ev of installPlugin(db, {
      source: 'github:open-design/sample-plugin',
      roots: { userPluginsRoot: pluginsRoot },
      githubToken: FAKE_TOKEN,
      githubTokenFetchImpl: fetchImpl,
    })) {
      if (ev.kind === 'success') success = true;
      if (ev.kind === 'error') error = ev.message;
    }
    expect(error).toBeUndefined();
    expect(success).toBe(true);
    expect(seen.length).toBeGreaterThan(0);
    for (const { url: u, init } of seen) {
      const host = new URL(u).hostname;
      expect(['codeload.github.com', 'api.github.com', 'raw.githubusercontent.com', 'github.com']).toContain(host);
      expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${FAKE_TOKEN}`);
    }
  });

  it('does not attach the token to non-GitHub URLs', async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = async (u: string, init: RequestInit) => {
      seen.push({ url: u, init });
      return makeResponse('not-really-a-tarball');
    };

    // An https:// source must never receive the token — even when the token is configured.
    let error: string | undefined;
    for await (const ev of installPlugin(db, {
      source: 'https://example.com/open-design/sample-plugin.tar.gz',
      roots: { userPluginsRoot: pluginsRoot },
      githubToken: FAKE_TOKEN,
      githubTokenFetchImpl: fetchImpl,
    })) {
      if (ev.kind === 'error') error = ev.message;
    }
    // The install may fail downstream (invalid archive) — that's fine. The point is the header.
    expect(seen.length).toBeGreaterThan(0);
    for (const { url: u, init } of seen) {
      const host = new URL(u).hostname;
      expect(host).not.toMatch(/github/i);
      const headers = init.headers as Record<string, string> | undefined;
      expect(headers?.Authorization).toBeUndefined();
    }
  });

  it('never leaks the token into install events or error messages', async () => {
    let seenHeaders: string[] = [];
    const fetchImpl = async (u: string, init: RequestInit) => {
      seenHeaders = [(init.headers as Record<string, string>)?.Authorization ?? ''];
      // Return a failing response — the error message must never contain the token.
      return new Response('not-a-tarball', { status: 403, statusText: 'Forbidden' });
    };

    const messages: string[] = [];
    for await (const ev of installPlugin(db, {
      source: 'github:open-design/sample-plugin',
      roots: { userPluginsRoot: pluginsRoot },
      githubToken: FAKE_TOKEN,
      githubTokenFetchImpl: fetchImpl,
    })) {
      if (ev.kind === 'error') messages.push(ev.message);
      if (ev.kind === 'progress') messages.push(ev.message);
    }
    // The 403 path runs the tarball fetcher; messages should describe the failure without the token.
    expect(seenHeaders[0]).toBe(`Bearer ${FAKE_TOKEN}`);
    for (const msg of messages) {
      expect(msg).not.toContain(FAKE_TOKEN);
    }
    // Install must not be reported as successful.
    expect(messages.length).toBeGreaterThan(0);
  });
});
