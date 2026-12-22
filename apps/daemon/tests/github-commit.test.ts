// Guarded GitHub commit/push: dry-run builds the blob/tree/commit plan
// without touching the remote ref; a real push requires confirm (caller
// must have seen the plan first) and PATCHes the ref. The token is never
// part of a URL, a message, or any returned payload.

import { describe, expect, it } from 'vitest';
import { commitGitHubFile } from '../src/github-commit.js';
import type { GitHubRequestFetcher } from '../src/github-token.js';

const FAKE_TOKEN = 'ghp_never_leak_me_9f8e7d6c5b4a3210';

interface SeenCall { method: string; path: string; body?: unknown; headers: Record<string, string> }

function makeMockFetch(seen: SeenCall[], overrides?: Record<string, (call: SeenCall) => Response | null>): GitHubRequestFetcher {
  return async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/api\/v3/, '');
    const method = (init.method ?? 'GET').toUpperCase();
    const headers = (init.headers ?? {}) as Record<string, string>;
    const call: SeenCall = { method, path, body: init.body !== undefined ? JSON.parse(String(init.body)) : undefined, headers };
    seen.push(call);

    for (const [pattern, handler] of Object.entries(overrides ?? {})) {
      if (path.includes(pattern) && method === (pattern.startsWith('PATCH') ? 'PATCH' : method)) {
        const res = handler(call);
        if (res) return res;
      }
    }

    if (method === 'GET' && /\/git\/ref\/heads\//.test(path)) {
      return new Response(JSON.stringify({ ref: 'refs/heads/main', object: { type: 'commit', sha: 'basesha123' } }), { status: 200 });
    }
    if (method === 'GET' && /\/git\/commits\/[0-9a-z]+$/.test(path)) {
      return new Response(JSON.stringify({ sha: 'basesha123', tree: { sha: 'basetree456' } }), { status: 200 });
    }
    if (method === 'POST' && /\/git\/blobs$/.test(path)) {
      return new Response(JSON.stringify({ sha: 'newblob789' }), { status: 201 });
    }
    if (method === 'POST' && /\/git\/trees$/.test(path)) {
      return new Response(JSON.stringify({ sha: 'newtreeabc' }), { status: 201 });
    }
    if (method === 'POST' && /\/git\/commits$/.test(path)) {
      return new Response(JSON.stringify({ sha: 'newcommitdef' }), { status: 201 });
    }
    if (method === 'PATCH' && /\/git\/refs\/heads\//.test(path)) {
      return new Response(JSON.stringify({ ref: 'refs/heads/main' }), { status: 200 });
    }
    return new Response('not found', { status: 404 });
  };
}

function baseOptions(overrides?: Record<string, unknown>) {
  return {
    token: FAKE_TOKEN,
    repo: 'owner/repo',
    branch: 'main',
    path: 'src/index.ts',
    content: 'console.log("hello");\n',
    message: 'test commit',
    dryRun: true,
    ...overrides,
  };
}

describe('commitGitHubFile', () => {
  it('refuses to run without a token', async () => {
    const result = await commitGitHubFile(baseOptions({ token: '' }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('TOKEN_MISSING');
  });

  it('rejects bad repo/branch/path/message', async () => {
    for (const [patch, code] of [
      [{ repo: 'not-a-path' }, 'BAD_REPO'],
      [{ branch: '../escape' }, 'BAD_BRANCH'],
      [{ path: '../evil.ts' }, 'BAD_PATH'],
      [{ path: '/absolute.ts' }, 'BAD_PATH'],
      [{ message: '   ' }, 'BAD_MESSAGE'],
    ] as Array<[Record<string, unknown>, string]>) {
      const result = await commitGitHubFile(baseOptions(patch));
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.code).toBe(code);
    }
  });

  it('dry-run does read-only lookups and returns the plan', async () => {
    const seen: SeenCall[] = [];
    const result = await commitGitHubFile(baseOptions({ fetchImpl: makeMockFetch(seen) }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.dryRun).toBe(true);
    expect(result.plan).toMatchObject({
      repo: 'owner/repo',
      branch: 'main',
      path: 'src/index.ts',
      message: 'test commit',
      baseCommit: 'basesha123',
    });
    expect(result.plan.contentSha256).toMatch(/^[0-9a-f]{64}$/);
    // Dry-run creates nothing — not even dangling blob/tree/commit objects.
    expect(result.plan.newBlob).toBeUndefined();
    expect(result.plan.newTree).toBeUndefined();
    expect(result.plan.newCommit).toBeUndefined();

    const patchCalls = seen.filter((c) => c.method === 'PATCH');
    expect(patchCalls).toHaveLength(0);
    const postCalls = seen.filter((c) => c.method === 'POST');
    expect(postCalls).toHaveLength(0);
    const getCalls = seen.filter((c) => c.method === 'GET');
    expect(getCalls).toHaveLength(2); // ref + base commit
  });

  it('real push creates blob/tree/commit then PATCHes the ref', async () => {
    const seen: SeenCall[] = [];
    const result = await commitGitHubFile(baseOptions({ dryRun: false, fetchImpl: makeMockFetch(seen) }));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.dryRun).toBe(false);
    expect(result.plan.newCommit).toBe('newcommitdef');

    const postCalls = seen.filter((c) => c.method === 'POST');
    const blobCalls = postCalls.filter((c) => c.path.includes('/git/blobs'));
    expect(blobCalls).toHaveLength(1);
    expect((blobCalls[0]!.body as Record<string, unknown>).encoding).toBe('base64');

    const patchCalls = seen.filter((c) => c.method === 'PATCH');
    expect(patchCalls).toHaveLength(1);
    expect(patchCalls[0]!.path).toContain('/git/refs/heads/main');
    expect((patchCalls[0]!.body as Record<string, unknown>).sha).toBe('newcommitdef');
  });

  it('returns BRANCH_NOT_FOUND when the ref is missing', async () => {
    const seen: SeenCall[] = [];
    const fetchImpl: GitHubRequestFetcher = async (url: string, init: RequestInit) => {
      seen.push({ method: init.method ?? 'GET', path: new URL(url).pathname, headers: (init.headers ?? {}) as Record<string, string> });
      return new Response('Not Found', { status: 404 });
    };
    const result = await commitGitHubFile(baseOptions({ fetchImpl }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('BRANCH_NOT_FOUND');
  });

  it('never leaks the token into messages or URLs', async () => {
    const seen: SeenCall[] = [];
    const fetchImpl: GitHubRequestFetcher = async (url: string, init: RequestInit) => {
      seen.push({ method: init.method ?? 'GET', path: new URL(url).pathname, headers: (init.headers ?? {}) as Record<string, string> });
      return new Response('Unauthorized', { status: 401 });
    };
    const result = await commitGitHubFile(baseOptions({ fetchImpl }));
    expect(result.ok).toBe(false);
    const messages = [result.ok ? result.plan?.message : result.message].filter(Boolean);
    for (const msg of messages) {
      expect(String(msg)).not.toContain(FAKE_TOKEN);
    }
    for (const call of seen) {
      expect(call.path).not.toContain(FAKE_TOKEN);
    }
  });

  it('rejects oversized content', async () => {
    const result = await commitGitHubFile(baseOptions({ content: 'x'.repeat(11 * 1024 * 1024) }));
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('CONTENT_TOO_LARGE');
  });
});
