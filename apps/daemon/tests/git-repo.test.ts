// Managed GitHub checkout: pull (clone/reuse), push (PR branch). The token is
// only ever handed to git through the credential helper — never argv, URL, or
// a returned payload. Dry-run is GET-only: no checkout/commit/push; the real
// push requires confirm and creates a PR, never a direct commit to the base.

import { mkdtempSync, mkdirSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase, closeDatabase, insertProject } from '../src/db.js';
import {
  pullGitRepo,
  pushGitRepo,
  planGitRepoPush,
  attachGitRepo,
  gitReposDir,
  cloneDirFor,
  parseRepoInput,
  type GitExec,
} from '../src/git-repo.js';

const FAKE_TOKEN = 'ghp_never_leak_me_9f8e7d6c5b4a3210';

interface FakeGitState {
  calls?: Array<{ args: string[]; cwd?: string; env?: NodeJS.ProcessEnv }>;
  // What the fake should answer for `rev-parse` variants.
  originBaseBranch?: string; // default 'origin/main'
  headBranch?: string;       // default 'main'
  baseSha?: string;          // default 'basesha123'
  status?: string;           // default porcelain content
  failClone?: boolean;
  failFetch?: boolean;
  failPush?: boolean;
  insideWorkTree?: boolean;  // default true (attachGitRepo gate)
  originUrl?: string | null; // default https://github.com/owner/repo.git; null = no remote
  userName?: string;         // git config user.name answer (empty = unset)
  userEmail?: string;        // git config user.email answer (empty = unset)
  // Remote state for ls-remote / verify.
  remoteBaseSha?: string;    // refs/heads/main on the remote (default: local baseSha)
  remoteBranchSha?: string;  // refs/heads/<prBranch> before any push
  pushedSha?: string;        // sha after a successful push (default 'pushedsha789')
  verifyMismatch?: boolean;  // ls-remote reports a different sha after push
}

function makeFakeExec(state: FakeGitState = {}): GitExec {
  let pushed = false;
  let committed = false;
  const exec: GitExec = async (args, options) => {
    (state.calls ??= []).push({ args: [...args], ...(options.cwd !== undefined ? { cwd: options.cwd } : {}), ...(options.env !== undefined ? { env: options.env } : {}) });
    const cmd = args[0] ?? '';
    if (cmd === 'clone') {
      if (state.failClone) throw new Error('fatal: repository not found');
      const dir = args[args.length - 1]!;
      mkdirSync(path.join(dir, '.git'), { recursive: true });
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'fetch') {
      if (state.failFetch) throw new Error('fatal: unable to access remote');
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'ls-remote') {
      const lines: string[] = [];
      for (const ref of args.slice(2)) {
        if (ref === 'refs/heads/main') {
          lines.push(`${state.remoteBaseSha ?? state.baseSha ?? 'basesha123'}\trefs/heads/main`);
        } else if (ref.startsWith('refs/heads/od/')) {
          if (pushed) lines.push(`${state.verifyMismatch ? 'othersha111' : (state.pushedSha ?? 'pushedsha789')}\t${ref}`);
          else if (state.remoteBranchSha) lines.push(`${state.remoteBranchSha}\t${ref}`);
        }
      }
      return { stdout: lines.length ? lines.join('\n') + '\n' : '', stderr: '' };
    }
    if (cmd === 'rev-parse') {
      if (args.includes('--is-inside-work-tree')) {
        return { stdout: `${state.insideWorkTree === false ? 'false' : 'true'}\n`, stderr: '' };
      }
      if (args.includes('origin/HEAD')) return { stdout: `${state.originBaseBranch ?? 'origin/main'}\n`, stderr: '' };
      if (args[1]?.startsWith('origin/')) {
        return { stdout: `${state.remoteBaseSha ?? state.baseSha ?? 'basesha123'}\n`, stderr: '' };
      }
      if (args.includes('HEAD')) {
        return { stdout: `${committed ? (state.pushedSha ?? 'pushedsha789') : (state.baseSha ?? 'basesha123')}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'remote') {
      if (args[1] === 'get-url') {
        if (state.originUrl === null) throw new Error('fatal: no remote named "origin"');
        return { stdout: `${state.originUrl ?? 'https://github.com/owner/repo.git'}\n`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'status') {
      return { stdout: state.status ?? ' M file.txt\n?? new-file.txt\n', stderr: '' };
    }
    if (cmd === 'branch') {
      // `git branch --list <name>` — pretend the PR branch does not exist yet.
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'checkout') {
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'add') {
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'commit') {
      committed = true;
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'push') {
      if (state.failPush) throw new Error('! [rejected] od/x -> od/x (non-fast-forward) — Updates were rejected because the tip of your current branch is behind');
      pushed = true;
      return { stdout: '', stderr: '' };
    }
    if (cmd === 'config') {
      if (args[1] === 'user.name') return { stdout: state.userName ? `${state.userName}\n` : '', stderr: '' };
      if (args[1] === 'user.email') return { stdout: state.userEmail ? `${state.userEmail}\n` : '', stderr: '' };
      return { stdout: '', stderr: '' };
    }
    return { stdout: '', stderr: '' };
  };
  return exec;
}

function makeFetch(
  seen: Array<{ method: string; path: string }>,
  status = 201,
  html_url = 'https://github.com/owner/repo/pull/42',
  opts: { existingPr?: boolean; headSha?: string } = {},
) {
  let created = false;
  const prFor = (headSha: string) => ({
    number: 42,
    html_url,
    head: { sha: headSha, ref: 'od/test' },
    base: { ref: 'main' },
  });
  return async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const method = (init.method ?? 'GET').toUpperCase();
    seen.push({ method, path: u.pathname });
    if (u.pathname.endsWith('/pulls') && method === 'GET') {
      if (opts.existingPr) return new Response(JSON.stringify([prFor(opts.headSha ?? 'oldsha000')]), { status: 200 });
      if (created) return new Response(JSON.stringify([prFor(opts.headSha ?? 'pushedsha789')]), { status: 200 });
      return new Response('[]', { status: 200 });
    }
    if (u.pathname.endsWith('/pulls') && method === 'POST') {
      if (opts.existingPr) return new Response(JSON.stringify({ message: 'A pull request already exists' }), { status: 422 });
      created = true;
      return new Response(JSON.stringify({ html_url, number: 42 }), { status });
    }
    return new Response('{}', { status: 404 });
  };
}

describe('parseRepoInput', () => {
  it('accepts bare owner/repo', () => {
    expect(parseRepoInput('owner/repo')).toEqual({ owner: 'owner', repo: 'repo' });
  });
  it('accepts https URLs (root only) and strips .git', () => {
    expect(parseRepoInput('https://github.com/owner/repo')).toEqual({ owner: 'owner', repo: 'repo' });
    expect(parseRepoInput('https://github.com/owner/repo.git')).toEqual({ owner: 'owner', repo: 'repo' });
  });
  it('rejects non-GitHub URLs and malformed slugs', () => {
    expect(parseRepoInput('https://evil.example.com/owner/repo')).toBeNull();
    expect(parseRepoInput('../../etc')).toBeNull();
    expect(parseRepoInput('just-owner')).toBeNull();
    expect(parseRepoInput('')).toBeNull();
  });
});

describe('pullGitRepo / pushGitRepo', () => {
  let tempDir: string;
  let execState: FakeGitState;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'od-git-repo-'));
    openDatabase(tempDir, { dataDir: tempDir });
    execState = {};
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function db() {
    return openDatabase(tempDir, { dataDir: tempDir });
  }

  it('refuses to run without a token', async () => {
    const result = await pullGitRepo(
      { dataDir: tempDir, db: db(), env: { OPEN_DESIGN_GITHUB_TOKEN: '' }, execImpl: makeFakeExec(execState) },
      { repo: 'owner/repo' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('TOKEN_MISSING');
  });

  it('clones, registers, and reuses an already-managed clone', async () => {
    const env = { OPEN_DESIGN_GITHUB_TOKEN: FAKE_TOKEN };
    const options = { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState) };

    const first = await pullGitRepo(options, { repo: 'owner/repo' });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.reused).toBe(false);
    expect(first.name).toBe('repo');
    expect((execState.calls ?? []).filter((c) => c.args[0] === 'clone')).toHaveLength(1);
    // The token must never appear on argv anywhere.
    for (const call of (execState.calls ?? [])) {
      expect(call.args.join(' ')).not.toContain(FAKE_TOKEN);
    }
    // The managed clone is under the data dir, not the DB.
    expect(first.dir).toBe(cloneDirFor(tempDir, first.id));
    expect(existsSync(path.join(first.dir, '.git'))).toBe(true);

    // The project record exists with the gitRepo metadata.
    const project = db().prepare(`SELECT * FROM projects WHERE id = ?`).get(first.id) as Record<string, unknown>;
    expect(project).toBeTruthy();
    const meta = JSON.parse(String(project.metadata_json));
    expect(meta.baseDir).toBe(first.dir);
    expect(meta.gitRepo).toEqual({ owner: 'owner', repo: 'repo' });

    // Re-pulling the same repo reuses the clone and the project row.
    const second = await pullGitRepo(options, { repo: 'owner/repo' });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.reused).toBe(true);
    expect(second.id).toBe(first.id);
    expect((execState.calls ?? []).filter((c) => c.args[0] === 'clone')).toHaveLength(1);
  });

  it('rejects an unparseable repo input before any token check', async () => {
    const result = await pullGitRepo(
      { dataDir: tempDir, db: db(), env: { OPEN_DESIGN_GITHUB_TOKEN: FAKE_TOKEN }, execImpl: makeFakeExec(execState) },
      { repo: 'https://evil.example.com/owner/repo' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('BAD_INPUT');
  });

  it('dry-run plan is GET-only: no checkout/commit/push, and reports the plan', async () => {
    const env = { OPEN_DESIGN_GITHUB_TOKEN: FAKE_TOKEN };
    const pulled = await pullGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState) },
      { repo: 'owner/repo' },
    );
    expect(pulled.ok).toBe(true);
    if (!pulled.ok) return;

    (execState.calls = []).length = 0;
    const seen: Array<{ method: string; path: string }> = [];
    const plan = await planGitRepoPush(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState), fetchImpl: makeFetch(seen) },
      pulled.id,
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.plan.baseBranch).toBe('main');
    expect(plan.plan.prBranch).toBe(`od/${pulled.id.slice(0, 8)}`);
    expect(plan.plan.files).toEqual(['file.txt', 'new-file.txt']);
    expect(plan.plan.changes).toEqual([
      { path: 'file.txt', status: 'modified' },
      { path: 'new-file.txt', status: 'added' },
    ]);
    expect(plan.plan.counts).toEqual({ added: 1, modified: 1, deleted: 0, renamed: 0 });
    expect(plan.plan.baseSha).toBe('basesha123');
    expect(plan.plan.fetched).toBe(true);
    expect(plan.plan.remoteBranchExists).toBe(false);
    expect(plan.plan.existingPr).toBeNull();
    // Plan-only: fetch/ls-remote/rev-parse/status, no checkout/add/commit/push.
    const mutations = (execState.calls ?? []).filter((c) => ['checkout', 'add', 'commit', 'push'].includes(c.args[0] ?? ''));
    expect(mutations).toEqual([]);
    expect((execState.calls ?? []).some((c) => c.args[0] === 'fetch')).toBe(true);

    const dryRun = await pushGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState), fetchImpl: makeFetch(seen) },
      { id: pulled.id, dryRun: true, message: 'dry-run check' },
    );
    expect(dryRun.ok).toBe(true);
    if (!dryRun.ok) return;
    expect(dryRun.dryRun).toBe(true);
    expect(dryRun.plan.message).toBe('dry-run check');
    // The dry run must not have created any remote objects either.
    const mutationsAfter = (execState.calls ?? []).filter((c) => ['checkout', 'add', 'commit', 'push'].includes(c.args[0] ?? ''));
    expect(mutationsAfter).toEqual([]);
  });

  it('refuses a real push without confirm', async () => {
    const env = { OPEN_DESIGN_GITHUB_TOKEN: FAKE_TOKEN };
    const pulled = await pullGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState) },
      { repo: 'owner/repo' },
    );
    expect(pulled.ok).toBe(true);
    if (!pulled.ok) return;

    const result = await pushGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState), fetchImpl: makeFetch([]) },
      { id: pulled.id, dryRun: false, confirm: false },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('BAD_INPUT');
  });

  it('pushes to a PR branch and opens a PR (confirm + clean tree)', async () => {
    const env = { OPEN_DESIGN_GITHUB_TOKEN: FAKE_TOKEN };
    const pulled = await pullGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState) },
      { repo: 'owner/repo' },
    );
    expect(pulled.ok).toBe(true);
    if (!pulled.ok) return;

    (execState.calls = []).length = 0;
    const seen: Array<{ method: string; path: string }> = [];
    const fetchImpl = makeFetch(seen);

    const result = await pushGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState), fetchImpl },
      { id: pulled.id, dryRun: false, confirm: true, message: 'Confirmed push' },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.dryRun).toBe(false);
    expect(result.prUrl).toBe('https://github.com/owner/repo/pull/42');

    const cmds = (execState.calls ?? []).map((c) => c.args[0]);
    expect(cmds).toContain('checkout');
    expect(cmds).toContain('add');
    expect(cmds).toContain('commit');
    expect(cmds).toContain('push');
    const pushCall = (execState.calls ?? []).find((c) => c.args[0] === 'push');
    expect(pushCall?.args.join(' ')).toContain('origin');
    // Commit identity falls back to the repo owner — nothing else is configured.
    const commitCall = (execState.calls ?? []).find((c) => c.args[0] === 'commit');
    expect(commitCall?.env?.GIT_AUTHOR_NAME).toBe('owner');
    expect(commitCall?.env?.GIT_AUTHOR_EMAIL).toBe('owner@users.noreply.github.com');
    expect(commitCall?.env?.GIT_COMMITTER_NAME).toBe('owner');
    expect(commitCall?.env?.GIT_COMMITTER_EMAIL).toBe('owner@users.noreply.github.com');
    // The PR was created against the default branch, then read back to verify.
    expect(seen.filter((s) => s.method === 'POST')).toEqual([{ method: 'POST', path: '/repos/owner/repo/pulls' }]);
    expect(seen.some((s) => s.method === 'GET' && s.path === '/repos/owner/repo/pulls')).toBe(true);
    expect(result.verified).toBe(true);
    expect(result.verification?.remoteSha).toBe('pushedsha789');
    const checkoutCall = (execState.calls ?? []).find((c) => c.args[0] === 'checkout');
    expect(checkoutCall?.args.join(' ')).toContain('origin/main');
    // The token must not appear anywhere in argv or paths.
    for (const call of (execState.calls ?? [])) {
      expect(call.args.join(' ')).not.toContain(FAKE_TOKEN);
    }
    expect(seen.map((s) => s.path).join(' ')).not.toContain(FAKE_TOKEN);
  });

  it('commits as the Authentik-authenticated user when injected (trusted-proxy mode)', async () => {
    const env = { OPEN_DESIGN_GITHUB_TOKEN: FAKE_TOKEN };
    const pulled = await pullGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState) },
      { repo: 'owner/repo' },
    );
    expect(pulled.ok).toBe(true);
    if (!pulled.ok) return;

    (execState.calls = []).length = 0;
    const seen: Array<{ method: string; path: string }> = [];
    const fetchImpl = makeFetch(seen);

    const result = await pushGitRepo(
      {
        dataDir: tempDir,
        db: db(),
        env,
        execImpl: makeFakeExec(execState),
        fetchImpl,
        authenticatedIdentity: { name: 'Ethan Turk', email: 'ethan@example.com' },
      },
      { id: pulled.id, dryRun: false, confirm: true, message: 'Confirmed push' },
    );
    expect(result.ok).toBe(true);
    const commitCall = (execState.calls ?? []).find((c) => c.args[0] === 'commit');
    expect(commitCall?.env?.GIT_AUTHOR_NAME).toBe('Ethan Turk');
    expect(commitCall?.env?.GIT_AUTHOR_EMAIL).toBe('ethan@example.com');
    expect(commitCall?.env?.GIT_COMMITTER_NAME).toBe('Ethan Turk');
    expect(commitCall?.env?.GIT_COMMITTER_EMAIL).toBe('ethan@example.com');
  });

  it('uses the authenticated name with a noreply email when email is absent', async () => {
    const env = { OPEN_DESIGN_GITHUB_TOKEN: FAKE_TOKEN };
    const pulled = await pullGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState) },
      { repo: 'owner/repo' },
    );
    expect(pulled.ok).toBe(true);
    if (!pulled.ok) return;

    (execState.calls = []).length = 0;
    const seen: Array<{ method: string; path: string }> = [];
    const fetchImpl = makeFetch(seen);

    const result = await pushGitRepo(
      {
        dataDir: tempDir,
        db: db(),
        env,
        execImpl: makeFakeExec(execState),
        fetchImpl,
        authenticatedIdentity: { name: 'Ethan Turk' },
      },
      { id: pulled.id, dryRun: false, confirm: true, message: 'Confirmed push' },
    );
    expect(result.ok).toBe(true);
    const commitCall = (execState.calls ?? []).find((c) => c.args[0] === 'commit');
    expect(commitCall?.env?.GIT_AUTHOR_NAME).toBe('Ethan Turk');
    expect(commitCall?.env?.GIT_AUTHOR_EMAIL).toBe('Ethan Turk@users.noreply.github.com');
  });

  it('honors the env identity override over the checkout config', async () => {
    const env = {
      OPEN_DESIGN_GITHUB_TOKEN: FAKE_TOKEN,
      OPEN_DESIGN_GIT_AUTHOR_NAME: 'Env Bot',
      OPEN_DESIGN_GIT_AUTHOR_EMAIL: 'env-bot@example.com',
    };
    execState.userName = 'checkout-name';
    execState.userEmail = 'checkout@example.com';
    const pulled = await pullGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState) },
      { repo: 'owner/repo' },
    );
    expect(pulled.ok).toBe(true);
    if (!pulled.ok) return;

    (execState.calls = []).length = 0;
    const seen: Array<{ method: string; path: string }> = [];
    const fetchImpl = makeFetch(seen);

    const result = await pushGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState), fetchImpl },
      { id: pulled.id, dryRun: false, confirm: true, message: 'Confirmed push' },
    );
    expect(result.ok).toBe(true);
    const commitCall = (execState.calls ?? []).find((c) => c.args[0] === 'commit');
    expect(commitCall?.env?.GIT_AUTHOR_NAME).toBe('Env Bot');
    expect(commitCall?.env?.GIT_AUTHOR_EMAIL).toBe('env-bot@example.com');
  });

  it('honors the checkout git config when the env override is not set', async () => {
    const env = { OPEN_DESIGN_GITHUB_TOKEN: FAKE_TOKEN };
    execState.userName = 'Checkout Kitty';
    execState.userEmail = 'kitty@example.com';
    const pulled = await pullGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState) },
      { repo: 'owner/repo' },
    );
    expect(pulled.ok).toBe(true);
    if (!pulled.ok) return;

    (execState.calls = []).length = 0;
    const seen: Array<{ method: string; path: string }> = [];
    const fetchImpl = makeFetch(seen);

    const result = await pushGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState), fetchImpl },
      { id: pulled.id, dryRun: false, confirm: true, message: 'Confirmed push' },
    );
    expect(result.ok).toBe(true);
    const commitCall = (execState.calls ?? []).find((c) => c.args[0] === 'commit');
    expect(commitCall?.env?.GIT_AUTHOR_NAME).toBe('Checkout Kitty');
    expect(commitCall?.env?.GIT_AUTHOR_EMAIL).toBe('kitty@example.com');
  });

  it('reports CLEAN_TREE when the working tree matches HEAD', async () => {
    const env = { OPEN_DESIGN_GITHUB_TOKEN: FAKE_TOKEN };
    const pulled = await pullGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState) },
      { repo: 'owner/repo' },
    );
    expect(pulled.ok).toBe(true);
    if (!pulled.ok) return;

    // Simulate a clean tree.
    execState.status = '';
    const result = await pushGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState), fetchImpl: makeFetch([]) },
      { id: pulled.id, dryRun: false, confirm: true },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('CLEAN_TREE');
  });

  it('warns when the remote base moved and the plan is stale', async () => {
    const env = { OPEN_DESIGN_GITHUB_TOKEN: FAKE_TOKEN };
    const pulled = await pullGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState) },
      { repo: 'owner/repo' },
    );
    expect(pulled.ok).toBe(true);
    if (!pulled.ok) return;
    execState.remoteBaseSha = 'movedsha999';
    const plan = await planGitRepoPush(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState), fetchImpl: makeFetch([]) },
      pulled.id,
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.plan.warnings.some((w) => w.includes('moved'))).toBe(true);
  });

  it('reuses an existing remote branch and open PR instead of creating a new one', async () => {
    const env = { OPEN_DESIGN_GITHUB_TOKEN: FAKE_TOKEN };
    const pulled = await pullGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState) },
      { repo: 'owner/repo' },
    );
    expect(pulled.ok).toBe(true);
    if (!pulled.ok) return;
    execState.remoteBranchSha = 'oldsha000';
    const seen: Array<{ method: string; path: string }> = [];
    const fetchImpl = makeFetch(seen, 201, 'https://github.com/owner/repo/pull/42', { existingPr: true, headSha: 'pushedsha789' });
    const result = await pushGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState), fetchImpl },
      { id: pulled.id, dryRun: false, confirm: true, message: 'Update existing PR' },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.verified).toBe(true);
    expect(result.prUrl).toBe('https://github.com/owner/repo/pull/42');
    expect(seen.filter((s) => s.method === 'POST')).toEqual([]);
  });

  it('reports a non-fast-forward push as stage=push with a recovery hint', async () => {
    const env = { OPEN_DESIGN_GITHUB_TOKEN: FAKE_TOKEN };
    const pulled = await pullGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState) },
      { repo: 'owner/repo' },
    );
    expect(pulled.ok).toBe(true);
    if (!pulled.ok) return;
    execState.failPush = true;
    const result = await pushGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState), fetchImpl: makeFetch([]) },
      { id: pulled.id, dryRun: false, confirm: true },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('PUSH_FAILED');
      expect(result.stage).toBe('push');
      expect(result.recovery).toContain('remote branch moved');
    }
  });

  it('does not claim success when the remote branch does not match the pushed commit', async () => {
    const env = { OPEN_DESIGN_GITHUB_TOKEN: FAKE_TOKEN };
    const pulled = await pullGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState) },
      { repo: 'owner/repo' },
    );
    expect(pulled.ok).toBe(true);
    if (!pulled.ok) return;
    execState.verifyMismatch = true;
    const result = await pushGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState), fetchImpl: makeFetch([]) },
      { id: pulled.id, dryRun: false, confirm: true },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('VERIFY_FAILED');
      expect(result.stage).toBe('verify');
      expect(result.pushedSha).toBe('pushedsha789');
      expect(result.remoteSha).toBe('othersha111');
    }
  });

  it('fails the preflight plan up front when the token is missing', async () => {
    const env = { OPEN_DESIGN_GITHUB_TOKEN: FAKE_TOKEN };
    const pulled = await pullGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(execState) },
      { repo: 'owner/repo' },
    );
    expect(pulled.ok).toBe(true);
    if (!pulled.ok) return;
    const plan = await planGitRepoPush(
      { dataDir: tempDir, db: db(), env: { OPEN_DESIGN_GITHUB_TOKEN: '' }, execImpl: makeFakeExec(execState), fetchImpl: makeFetch([]) },
      pulled.id,
    );
    expect(plan.ok).toBe(false);
    if (!plan.ok) {
      expect(plan.code).toBe('TOKEN_MISSING');
      expect(plan.stage).toBe('preflight');
    }
  });

  it('surfaces a git clone failure as REPO_NOT_FOUND vs CLONE_FAILED', async () => {
    const env = { OPEN_DESIGN_GITHUB_TOKEN: FAKE_TOKEN };
    const failState: FakeGitState = { failClone: true };
    const notFound = await pullGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: makeFakeExec(failState) },
      { repo: 'owner/repo' },
    );
    expect(notFound.ok).toBe(false);
    if (!notFound.ok) expect(notFound.code).toBe('REPO_NOT_FOUND');

    const failState2: FakeGitState = {};
    const failing: GitExec = async () => {
      throw new Error('subprocess: network unreachable');
    };
    const failed = await pullGitRepo(
      { dataDir: tempDir, db: db(), env, execImpl: failing },
      { repo: 'owner/repo' },
    );
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.code).toBe('CLONE_FAILED');
  });
});

describe('attachGitRepo (existing projects)', () => {
  let tempDir: string;
  let execState: FakeGitState;

  beforeEach(() => {
    tempDir = mkdtempSync(path.join(tmpdir(), 'od-git-attach-'));
    openDatabase(tempDir, { dataDir: tempDir });
    execState = {};
  });

  afterEach(() => {
    closeDatabase();
    rmSync(tempDir, { recursive: true, force: true });
  });

  function db() {
    return openDatabase(tempDir, { dataDir: tempDir });
  }

  function makeExistingProject(options: { baseDir?: string | null; gitRepo?: { owner: string; repo: string } | null; id?: string } = {}) {
    const id = options.id ?? 'existing-project-1';
    const meta: Record<string, unknown> = { kind: 'prototype' };
    if (options.baseDir) meta.baseDir = options.baseDir;
    if (options.gitRepo) meta.gitRepo = options.gitRepo;
    const project = insertProject(db(), {
      id,
      name: 'existing-project',
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      metadata: meta,
    } as never);
    expect(project).toBeTruthy();
    return id;
  }

  it('attaches an existing project to a git checkout whose origin matches', async () => {
    const checkout = path.join(tempDir, 'checkout');
    makeExistingProject({ baseDir: checkout });
    const result = await attachGitRepo(
      { dataDir: tempDir, db: db(), execImpl: makeFakeExec(execState) },
      { id: 'existing-project-1', repo: 'owner/repo' },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.alreadyAttached).toBe(false);
    expect(result.gitRepo).toEqual({ owner: 'owner', repo: 'repo' });
    expect(result.baseDir).toBe(checkout);

    // The metadata was persisted.
    const row = db().prepare(`SELECT metadata_json FROM projects WHERE id = ?`).get('existing-project-1') as { metadata_json: string };
    const meta = JSON.parse(row.metadata_json);
    expect(meta.gitRepo).toEqual({ owner: 'owner', repo: 'repo' });

    // Token must never appear in argv.
    for (const call of (execState.calls ?? [])) {
      expect(call.args.join(' ')).not.toContain(FAKE_TOKEN);
    }
  });

  it('is idempotent when the same repo is already attached', async () => {
    const checkout = path.join(tempDir, 'checkout');
    makeExistingProject({ baseDir: checkout, gitRepo: { owner: 'owner', repo: 'repo' } });
    const result = await attachGitRepo(
      { dataDir: tempDir, db: db(), execImpl: makeFakeExec(execState) },
      { id: 'existing-project-1', repo: 'owner/repo' },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.alreadyAttached).toBe(true);
    // No git calls beyond the idempotency check — no rev-parse, no remote.
    expect((execState.calls ?? []).filter((c) => ['rev-parse', 'remote'].includes(c.args[0] ?? ''))).toHaveLength(0);
  });

  it('refuses to re-attach an already-attached project to a different repo', async () => {
    const checkout = path.join(tempDir, 'checkout');
    makeExistingProject({ baseDir: checkout, gitRepo: { owner: 'owner', repo: 'repo' } });
    const result = await attachGitRepo(
      { dataDir: tempDir, db: db(), execImpl: makeFakeExec(execState) },
      { id: 'existing-project-1', repo: 'owner/other' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('ALREADY_ATTACHED');
  });

  it('refuses a fully-managed project with no baseDir', async () => {
    makeExistingProject({});
    const result = await attachGitRepo(
      { dataDir: tempDir, db: db(), execImpl: makeFakeExec(execState) },
      { id: 'existing-project-1', repo: 'owner/repo' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('NO_BASE_DIR');
  });

  it('refuses a baseDir that is not a git working tree', async () => {
    const checkout = path.join(tempDir, 'checkout');
    makeExistingProject({ baseDir: checkout });
    execState.insideWorkTree = false;
    const result = await attachGitRepo(
      { dataDir: tempDir, db: db(), execImpl: makeFakeExec(execState) },
      { id: 'existing-project-1', repo: 'owner/repo' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('NOT_A_CHECKOUT');
  });

  it('refuses when the checkout origin belongs to a different repo', async () => {
    const checkout = path.join(tempDir, 'checkout');
    makeExistingProject({ baseDir: checkout });
    execState.originUrl = 'https://github.com/owner/other.git';
    const result = await attachGitRepo(
      { dataDir: tempDir, db: db(), execImpl: makeFakeExec(execState) },
      { id: 'existing-project-1', repo: 'owner/repo' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe('ORIGIN_MISMATCH');
      expect(result.message).toContain('owner/other');
    }
  });

  it('refuses when the checkout has no origin remote', async () => {
    const checkout = path.join(tempDir, 'checkout');
    makeExistingProject({ baseDir: checkout });
    execState.originUrl = null;
    const result = await attachGitRepo(
      { dataDir: tempDir, db: db(), execImpl: makeFakeExec(execState) },
      { id: 'existing-project-1', repo: 'owner/repo' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('ORIGIN_MISMATCH');
  });

  it('supports ssh-origin checkouts', async () => {
    const checkout = path.join(tempDir, 'checkout');
    makeExistingProject({ baseDir: checkout });
    execState.originUrl = 'git@github.com:owner/repo.git';
    const result = await attachGitRepo(
      { dataDir: tempDir, db: db(), execImpl: makeFakeExec(execState) },
      { id: 'existing-project-1', repo: 'owner/repo' },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.gitRepo).toEqual({ owner: 'owner', repo: 'repo' });
  });

  it('returns NOT_FOUND for an unknown project', async () => {
    const result = await attachGitRepo(
      { dataDir: tempDir, db: db(), execImpl: makeFakeExec(execState) },
      { id: 'does-not-exist', repo: 'owner/repo' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('NOT_FOUND');
  });

  it('rejects an unparseable repo input', async () => {
    const result = await attachGitRepo(
      { dataDir: tempDir, db: db(), execImpl: makeFakeExec(execState) },
      { id: 'existing-project-1', repo: '' },
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('BAD_INPUT');
  });
});
