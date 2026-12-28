// Managed git checkout of a GitHub repo: pull (clone/fetch), work, push (PR).
//
// The repo is cloned into <dataDir>/git-repos/<projectId> and surfaced to the
// user as an OpenDesign project (metadata.baseDir = the clone). The project
// routes then get their existing file read/write machinery for free. Push
// creates a PR branch off the current HEAD and opens a GitHub pull request
// against the repo's default branch — never a direct commit to the base.
//
// Design notes:
// - The token is read from the environment (OPEN_DESIGN_GITHUB_TOKEN) and only
//   ever handed to git through a credential helper, never argv, URL, or disk.
// - Every mutating operation is plan-first: a dry run reports the exact plan
//   (branch, base, changed files, base SHA) without touching the checkout or
//   the remote.
// - The repo is a pinned shallow clone (--depth 1) of the default branch;
//   re-pulls best-effort fetch the remote.

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { Database } from 'better-sqlite3';
import { parseGitHubRepo, githubRequest, type GitHubRequestFetcher } from './github-token.js';
import { resolveGithubRepositoryUrl } from './github-install-source.js';
import {
  getProject,
  insertProject,
  insertConversation,
  setTabs,
  ensureWorkspaceProject,
} from './db.js';
import type { WorkspaceResourceContext } from './collab/workspace-resource-mutation.js';
import { bindCreatedProjectToWorkspace } from './collab/created-project-workspace.js';

type SqliteDb = Database;

export interface ManagedProject {
  id: string;
  name: string;
  skillId?: string | null;
  designSystemId?: string | null;
  pendingPrompt?: string;
  metadata?: {
    kind?: 'prototype' | string;
    baseDir?: string;
    importedFrom?: string;
    gitRepo?: { owner: string; repo: string };
  } | null;
  createdAt: number;
  updatedAt: number;
}

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 180_000;
const CLONE_TIMEOUT_MS = 300_000;

export const GIT_REPO_DIR_NAME = 'git-repos';

export interface PullGitRepoOptions {
  dataDir: string;
  db: SqliteDb;
  workspaceContext?: WorkspaceResourceContext | null;
  execImpl?: GitExec;
  fetchImpl?: GitHubRequestFetcher;
  env?: NodeJS.ProcessEnv;
  randomId?: () => string;
  now?: () => number;
}

export interface PushGitRepoOptions {
  dataDir: string;
  db: SqliteDb;
  execImpl?: GitExec;
  fetchImpl?: GitHubRequestFetcher;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
  /**
   * The authenticated identity behind this push, set by the route handler from
   * the Authentik proxy headers in trusted-proxy mode. When present it wins as
   * the commit author (name + email). Never set from request headers in API-token
   * mode — the daemon only trusts proxy-supplied identity in that mode.
   */
  authenticatedIdentity?: { name: string; email?: string | null } | null;
}

export interface GitExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeout?: number;
}

export type GitExec = (
  args: string[],
  options: GitExecOptions,
) => Promise<{ stdout: string; stderr: string }>;

export interface ParsedGitRepo {
  owner: string;
  repo: string;
}

export interface PullGitRepoResult {
  ok: true;
  id: string;
  name: string;
  dir: string;
  owner: string;
  repo: string;
  branch: string;
  reused: boolean;
  conversationId: string;
  project: ManagedProject;
}

export interface PullGitRepoError {
  ok: false;
  code: 'BAD_INPUT' | 'TOKEN_MISSING' | 'REPO_NOT_FOUND' | 'CLONE_FAILED' | 'INTERNAL_ERROR';
  message: string;
  status?: number;
}

export type PullGitRepoOutcome = PullGitRepoResult | PullGitRepoError;

export type PushFileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

export interface PushFileChange {
  path: string;
  status: PushFileStatus;
}

export interface ExistingPr {
  number: number;
  htmlUrl: string;
  headSha: string;
  baseRef: string;
}

export interface PushPlan {
  id: string;
  repo: string; // owner/repo
  baseBranch: string;
  prBranch: string;
  files: string[];
  /** Per-file status, sorted by path. `files` is the same set as bare paths. */
  changes: PushFileChange[];
  counts: Record<PushFileStatus, number>;
  /** Local HEAD sha (the checkout's current commit). */
  baseSha: string;
  /** Remote base branch sha as seen locally after fetch, or null if unknown. */
  remoteBaseSha: string | null;
  /** Remote PR-branch sha from ls-remote, or null when the branch does not exist / is unknown. */
  remoteBranchSha: string | null;
  remoteBranchExists: boolean;
  existingPr: ExistingPr | null;
  /** Whether a fresh fetch from origin succeeded before reading state. */
  fetched: boolean;
  /** Non-fatal observations (stale base, existing branch/PR, fetch failure). */
  warnings: string[];
  message: string;
}

export interface PushVerification {
  localSha: string;
  remoteSha: string;
  prUrl: string | null;
  prNumber: number | null;
  headSha: string | null;
}

export interface PushGitRepoResult {
  ok: true;
  dryRun: boolean;
  id: string;
  plan: PushPlan;
  prUrl?: string;
  verified?: boolean;
  verification?: PushVerification;
}

export type PushStage = 'preflight' | 'push' | 'verify';

export interface PushGitRepoError {
  ok: false;
  code:
    | 'BAD_INPUT'
    | 'TOKEN_MISSING'
    | 'NOT_FOUND'
    | 'CLEAN_TREE'
    | 'STALE_PLAN'
    | 'PUSH_FAILED'
    | 'PR_CREATION_FAILED'
    | 'VERIFY_FAILED';
  message: string;
  status?: number;
  /** Which phase failed: read (preflight), write (push), or post-push read (verify). */
  stage?: PushStage;
  /** Local commit sha, when a commit was made before the failure. */
  pushedSha?: string;
  /** Remote branch sha observed during verification, when known. */
  remoteSha?: string;
  prUrl?: string;
  /** Plain-language next step for the user. */
  recovery?: string;
}

export type PushGitRepoOutcome = PushGitRepoResult | PushGitRepoError;

/** Managed-clone root. The checkout lives here, never under the DB. */
export interface AttachGitRepoOptions {
  dataDir: string;
  db: SqliteDb;
  execImpl?: GitExec;
  env?: NodeJS.ProcessEnv;
  now?: () => number;
}

export interface AttachGitRepoResult {
  ok: true;
  id: string;
  gitRepo: { owner: string; repo: string };
  baseDir: string;
  alreadyAttached: boolean;
}

export interface AttachGitRepoError {
  ok: false;
  code:
    | 'BAD_INPUT'
    | 'NOT_FOUND'
    | 'NO_BASE_DIR'
    | 'NOT_A_CHECKOUT'
    | 'ORIGIN_MISMATCH'
    | 'ALREADY_ATTACHED'
    | 'INTERNAL_ERROR';
  message: string;
}

export type AttachGitRepoOutcome = AttachGitRepoResult | AttachGitRepoError;

export function gitReposDir(dataDir: string): string {
  return path.join(dataDir, GIT_REPO_DIR_NAME);
}

export function cloneDirFor(dataDir: string, projectId: string): string {
  return path.join(gitReposDir(dataDir), projectId);
}

/**
 * Accept "owner/repo", a GitHub HTTPS URL (root only), or a .git URL.
 * Returns the canonical repo identity, or null for anything else.
 */
export function parseRepoInput(input: string): ParsedGitRepo | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const slug = parseGitHubRepo(trimmed);
  if (slug) return { owner: slug.owner, repo: slug.repo };
  const resolved = resolveGithubRepositoryUrl(trimmed);
  if (resolved.kind === 'repository') return { owner: resolved.owner, repo: resolved.repo };
  return null;
}

function gitEnv(env: NodeJS.ProcessEnv | undefined, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...(env ?? process.env),
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  };
}

/** Credential helper reading the token from the process env at expansion time. */
function authEnv(env: NodeJS.ProcessEnv | undefined): NodeJS.ProcessEnv {
  return {
    ...gitEnv(env),
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0:
      '!f() { echo "username=token"; echo "password=$OPEN_DESIGN_GITHUB_TOKEN"; }; f',
  };
}

async function defaultExec(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number },
): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync('git', args, {
      cwd: options.cwd,
      env: options.env,
      timeout: options.timeout ?? GIT_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
      killSignal: 'SIGKILL',
    });
    return { stdout: stdout ?? '', stderr: stderr ?? '' };
  } catch (error) {
    // execFile rejects with an error carrying stdout/stderr/code — rethrow
    // with a plain message so callers can map it to stable errors.
    const err = error as { stderr?: string; message?: string; code?: number };
    const stderr = typeof err.stderr === 'string' ? err.stderr.trim() : '';
    const detail = stderr || (typeof err.message === 'string' ? err.message : String(error));
    throw new Error(detail, { cause: error });
  }
}

function makeExec(provided: GitExec | undefined): GitExec {
  return provided ?? defaultExec;
}

async function isCheckout(dir: string): Promise<boolean> {
  try {
    await fs.stat(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

async function bestEffortFetch(exec: GitExec, dir: string, env?: NodeJS.ProcessEnv): Promise<void> {
  try {
    await exec(['fetch', '--depth', '1', '--update-shallow', 'origin'], {
      cwd: dir,
      env: gitEnv(env),
      timeout: 60_000,
    });
  } catch {
    // Best-effort: network may be unavailable or the clone was already fresh.
  }
}

function normalizeGitError(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) {
    const err = error as { message?: unknown; stderr?: string };
    if (typeof err.stderr === 'string' && err.stderr.trim()) {
      return err.stderr.trim().split('\n').filter(Boolean).slice(-3).join('\n');
    }
    if (typeof err.message === 'string' && err.message.trim()) {
      return err.message.trim().split('\n')[0] ?? '';
    }
  }
  if (typeof error === 'string') return error.trim().split('\n')[0] ?? '';
  return String(error);
}

export function listManagedGitRepoProjects(
  db: SqliteDb,
  filter?: { owner: string; repo: string },
): ManagedProject[] {
  const rows = db
    .prepare(`SELECT * FROM projects WHERE metadata_json LIKE '%"gitRepo"%'`)
    .all() as Record<string, any>[];
  const matches: ManagedProject[] = [];
  for (const row of rows) {
    try {
      const meta = JSON.parse(String(row.metadataJson ?? row.metadata_json)) as Record<string, unknown>;
      const gitRepo = meta?.gitRepo as { owner?: string; repo?: string } | undefined;
      if (!gitRepo?.owner || !gitRepo?.repo) continue;
      if (filter && (gitRepo.owner !== filter.owner || gitRepo.repo !== filter.repo)) continue;
      const project = getProject(db, String(row.id));
      if (project) matches.push(project);
    } catch {
      // Skip unparseable rows; they are not managed clones.
    }
  }
  return matches;
}

function conversationIdFor(db: SqliteDb, projectId: string): string {
  try {
    const row = db
      .prepare(
        `SELECT id FROM conversations WHERE project_id = ? ORDER BY created_at DESC LIMIT 1`,
      )
      .get(projectId) as { id: string } | undefined;
    return row?.id ?? '';
  } catch {
    return '';
  }
}

/**
 * Clone (or reuse) the managed checkout for `repo`, register it as an
 * OpenDesign project, and return it.
 */
export async function pullGitRepo(
  options: PullGitRepoOptions,
  input: { repo: string },
): Promise<PullGitRepoOutcome> {
  const { dataDir, db, randomId = randomUUID, now = Date.now, env } = options;
  const exec = makeExec(options.execImpl);
  const envForGit = gitEnv(env);

  const parsed = parseRepoInput(input.repo);
  if (!parsed) {
    return {
      ok: false,
      code: 'BAD_INPUT',
      message: `Not a GitHub repo: expected "owner/repo" or an https://github.com/<owner>/<repo> URL.`,
    };
  }
  const token = (env ?? process.env).OPEN_DESIGN_GITHUB_TOKEN;
  if (!token || !token.trim()) {
    return { ok: false, code: 'TOKEN_MISSING', message: 'GitHub access token is not configured.' };
  }

  const repoSlug = `${parsed.owner}/${parsed.repo}`;
  const existing = listManagedGitRepoProjects(db, { owner: parsed.owner, repo: parsed.repo })[0] ?? null;
  const id = existing?.id ?? randomId();
  const dir = cloneDirFor(dataDir, id);

  try {
    await fs.mkdir(gitReposDir(dataDir), { recursive: true });
    const alreadyCheckout = await isCheckout(dir);
    if (!alreadyCheckout) {
      const args = [
        'clone',
        '--depth', '1',
        '--single-branch',
        '--verbose',
        `https://github.com/${parsed.owner}/${parsed.repo}.git`,
        dir,
      ];
      try {
        await exec(args, { env: authEnv(env), timeout: CLONE_TIMEOUT_MS });
      } catch (error) {
        const err = normalizeGitError(error);
        const notFound = /not found|404|access denied|authentication|could not read/i.test(err);
        return {
          ok: false,
          code: notFound ? 'REPO_NOT_FOUND' : 'CLONE_FAILED',
          message: notFound
            ? `GitHub repo ${parsed.owner}/${parsed.repo} was not found (or is not accessible with the configured token).`
            : `git clone failed: ${err}`,
        };
      }
    } else {
      await bestEffortFetch(exec, dir, env);
    }

    let branch = '';
    try {
      const { stdout } = await exec(['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: dir,
        env: envForGit,
      });
      branch = stdout.trim();
    } catch {
      branch = '';
    }
    if (!branch) branch = 'main';

    if (existing) {
      return {
        ok: true,
        id: existing.id,
        name: existing.name,
        dir,
        owner: parsed.owner,
        repo: parsed.repo,
        branch,
        reused: true,
        conversationId: conversationIdFor(db, existing.id),
        project: { ...existing, name: existing.name },
      };
    }

    const nowMs = now();
    const project = db.transaction(() => {
      const created = insertProject(db, {
        id,
        name: parsed.repo,
        skillId: null,
        designSystemId: null,
        pendingPrompt: null,
        metadata: {
          kind: 'prototype',
          baseDir: dir,
          importedFrom: 'folder',
          gitRepo: {
            owner: parsed.owner,
            repo: parsed.repo,
          },
        },
        createdAt: nowMs,
        updatedAt: nowMs,
      });
      if (!created) throw new Error('project row was not inserted');
      const conversationId = randomId();
      insertConversation(db, {
        id: conversationId,
        projectId: id,
        title: `GitHub: ${repoSlug}`,
        createdAt: nowMs,
        updatedAt: nowMs,
      });
      setTabs(db, id, [], null);
      bindCreatedProjectToWorkspace(
        (row) => ensureWorkspaceProject(db, row),
        options.workspaceContext ?? null,
        id,
        nowMs,
      );
      return created;
    })();

    return {
      ok: true,
      id,
      name: project.name ?? parsed.repo,
      dir,
      owner: parsed.owner,
      repo: parsed.repo,
      branch,
      reused: false,
      conversationId: conversationIdFor(db, id),
      project,
    };
  } catch (error) {
    const err = normalizeGitError(error);
    return { ok: false, code: 'INTERNAL_ERROR', message: `Pull failed: ${err}` };
  }
}

function parsePorcelain(status: string): PushFileChange[] {
  const byPath = new Map<string, PushFileChange>();
  for (const line of status.split('\n')) {
    if (!line.trim()) continue;
    const xy = line.slice(0, 2);
    let file = line.slice(3);
    if (file.includes(' -> ')) file = file.split(' -> ')[1]!;
    file = file.trim();
    if (!file) continue;
    if (file === '.git' || file.startsWith('.git/')) continue;
    let statusKind: PushFileStatus;
    if (xy === '??') statusKind = 'added';
    else if (xy.includes('R')) statusKind = 'renamed';
    else if (xy.includes('D')) statusKind = 'deleted';
    else if (xy.includes('A') || xy.includes('C')) statusKind = 'added';
    else statusKind = 'modified';
    // Keep the most destructive / specific status if a path appears twice.
    const prev = byPath.get(file);
    if (!prev || (prev.status === 'modified' && statusKind !== 'modified')) {
      byPath.set(file, { path: file, status: statusKind });
    }
  }
  return [...byPath.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function countChanges(changes: PushFileChange[]): Record<PushFileStatus, number> {
  const counts: Record<PushFileStatus, number> = { added: 0, modified: 0, deleted: 0, renamed: 0 };
  for (const change of changes) counts[change.status] += 1;
  return counts;
}

/** Parse `git ls-remote` output (`<sha>\t<ref>`) into a ref -> sha map. */
function parseLsRemote(stdout: string): Map<string, string> {
  const refs = new Map<string, string>();
  for (const line of stdout.split('\n')) {
    const [sha, ref] = line.split('\t');
    if (sha && ref) refs.set(ref.trim(), sha.trim());
  }
  return refs;
}

/**
 * Best-effort lookup of an open PR for a head branch. Never throws: a lookup
 * failure is reported as "unknown", not as an error, so the plan still shows
 * local state.
 */
async function lookupOpenPr(
  owner: string,
  repo: string,
  prBranch: string,
  token: string,
  fetchImpl: GitHubRequestFetcher | undefined,
): Promise<ExistingPr | null> {
  try {
    const res = await githubRequest<Array<Record<string, unknown>>>(
      'GET',
      `/repos/${owner}/${repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${prBranch}`)}`,
      token,
      undefined,
      fetchImpl,
    );
    if (res.status < 200 || res.status >= 300 || !Array.isArray(res.data)) return null;
    const pr = res.data[0];
    if (!pr || typeof pr.html_url !== 'string') return null;
    const head = (pr.head ?? {}) as Record<string, unknown>;
    const base = (pr.base ?? {}) as Record<string, unknown>;
    return {
      number: typeof pr.number === 'number' ? pr.number : 0,
      htmlUrl: pr.html_url,
      headSha: typeof head.sha === 'string' ? head.sha : '',
      baseRef: typeof base.ref === 'string' ? base.ref : '',
    };
  } catch {
    return null;
  }
}

/**
 * Read-first push plan: fetch from origin, then read local HEAD / remote base
 * / working-tree status, and read the remote branch and open PR state. This
 * never mutates the checkout or the remote, so the dialog can show exactly
 * what a push would do (and warn about a stale base or an existing PR)
 * before anything is written.
 */
export async function planGitRepoPush(
  options: PushGitRepoOptions,
  projectId: string,
): Promise<{ ok: true; plan: PushPlan } | PushGitRepoError> {
  const { db, execImpl, env, fetchImpl } = options;
  const exec = makeExec(execImpl);
  const envForGit = gitEnv(env);

  const project = getProject(db, projectId);
  if (!project) {
    return { ok: false, code: 'NOT_FOUND', stage: 'preflight', message: `Project ${projectId} not found.` };
  }
  const meta = (project.metadata ?? {}) as Record<string, unknown>;
  const gitRepo = meta.gitRepo as { owner?: string; repo?: string } | undefined;
  if (!gitRepo?.owner || !gitRepo?.repo) {
    return { ok: false, code: 'BAD_INPUT', stage: 'preflight', message: 'Project is not backed by a GitHub repo.' };
  }
  const baseDir = typeof meta.baseDir === 'string' ? meta.baseDir : null;
  if (!baseDir) {
    return { ok: false, code: 'NOT_FOUND', stage: 'preflight', message: 'Managed clone directory is missing.' };
  }
  const token = (env ?? process.env).OPEN_DESIGN_GITHUB_TOKEN;
  if (!token || !token.trim()) {
    return {
      ok: false,
      code: 'TOKEN_MISSING',
      stage: 'preflight',
      message: 'GitHub access token is not configured — nothing was pushed. Set OPEN_DESIGN_GITHUB_TOKEN and try again.',
      recovery: 'Configure the GitHub token, then re-check the plan.',
    };
  }
  const repoSlug = `${gitRepo.owner}/${gitRepo.repo}`;

  // 1. Read the remote first: fetch so the base and remote branch are fresh.
  let fetched = true;
  try {
    await exec(['fetch', '--prune', 'origin'], { cwd: baseDir, env: authEnv(env), timeout: 60_000 });
  } catch {
    fetched = false;
  }

  // 2. Re-read local state after the fetch.
  let baseSha = '';
  let baseBranch = '';
  let remoteBaseSha: string | null = null;
  let changes: PushFileChange[] = [];
  try {
    const { stdout: sha } = await exec(['rev-parse', 'HEAD'], { cwd: baseDir, env: envForGit });
    baseSha = sha.trim();
    try {
      const { stdout: branchOut } = await exec(
        ['rev-parse', '--abbrev-ref', 'origin/HEAD'],
        { cwd: baseDir, env: envForGit },
      );
      baseBranch = branchOut.trim().replace(/^origin\//, '');
    } catch {
      baseBranch = '';
    }
    if (!baseBranch) baseBranch = 'main';
    try {
      const { stdout: remoteSha } = await exec(['rev-parse', `origin/${baseBranch}`], {
        cwd: baseDir,
        env: envForGit,
      });
      remoteBaseSha = remoteSha.trim() || null;
    } catch {
      remoteBaseSha = null;
    }
    const { stdout: status } = await exec(
      ['status', '--porcelain', '--untracked-files=all'],
      { cwd: baseDir, env: envForGit },
    );
    changes = parsePorcelain(status);
  } catch (error) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      stage: 'preflight',
      message: `Managed clone is unusable: ${normalizeGitError(error)}`,
    };
  }

  const prBranch = `od/${projectId.slice(0, 8)}`;
  const warnings: string[] = [];
  if (!fetched) {
    warnings.push('Could not fetch from GitHub — showing the last known remote state. The push may be based on a stale base.');
  }

  // 3. Read the remote branch and any open PR for it.
  let remoteBranchSha: string | null = null;
  let remoteBranchExists = false;
  try {
    const { stdout } = await exec(
      ['ls-remote', 'origin', `refs/heads/${prBranch}`, `refs/heads/${baseBranch}`],
      { cwd: baseDir, env: authEnv(env), timeout: 60_000 },
    );
    const refs = parseLsRemote(stdout);
    const branchSha = refs.get(`refs/heads/${prBranch}`);
    if (branchSha) {
      remoteBranchExists = true;
      remoteBranchSha = branchSha;
    }
    const remoteBase = refs.get(`refs/heads/${baseBranch}`);
    if (remoteBase && baseSha && remoteBase !== baseSha) {
      warnings.push(
        `The remote ${baseBranch} branch moved (${remoteBase.slice(0, 7)} vs local HEAD ${baseSha.slice(0, 7)}) — the push will be built from the fresh remote base.`,
      );
    }
  } catch {
    // Remote branch state unknown; the push will still be verified after writing.
  }
  if (remoteBranchExists) {
    warnings.push(`A remote branch ${prBranch} already exists — pushing will update it (only this OpenDesign branch is ever force-pushed).`);
  }

  const existingPr = await lookupOpenPr(gitRepo.owner, gitRepo.repo, prBranch, token.trim(), fetchImpl);
  if (existingPr) {
    warnings.push(`An open pull request already exists for ${prBranch} (#${existingPr.number}) — pushing will update that PR instead of opening a new one.`);
  }

  return {
    ok: true,
    plan: {
      id: projectId,
      repo: repoSlug,
      baseBranch,
      prBranch,
      files: changes.map((c) => c.path),
      changes,
      counts: countChanges(changes),
      baseSha,
      remoteBaseSha,
      remoteBranchSha,
      remoteBranchExists,
      existingPr,
      fetched,
      warnings,
      message: '',
    },
  };
}

/**
 * Resolve the identity the push commit records, WITHOUT modifying the checkout
 * or any config on disk. Precedence:
 *  1. The authenticated Authentik user behind the request (trusted-proxy mode).
 *  2. OPEN_DESIGN_GIT_AUTHOR_NAME / OPEN_DESIGN_GIT_AUTHOR_EMAIL (explicit env).
 *  3. The checkout's own git config (best effort; the daemon cannot see the
 *     user's host global config).
 *  4. The repo owner as a deterministic last resort.
 * The resolved identity is passed to the commit purely via env vars.
 */
async function resolveCommitIdentity(
  env: NodeJS.ProcessEnv | undefined,
  exec: GitExec,
  baseDir: string,
  owner: string | undefined,
  authenticatedIdentity?: { name: string; email?: string | null } | null,
): Promise<{ name: string; email: string }> {
  const authedName = authenticatedIdentity?.name?.trim();
  if (authedName) {
    const authedEmail = authenticatedIdentity?.email?.trim();
    return {
      name: authedName,
      email: authedEmail || `${authedName}@users.noreply.github.com`,
    };
  }

  const envName = env?.OPEN_DESIGN_GIT_AUTHOR_NAME?.trim();
  const envEmail = env?.OPEN_DESIGN_GIT_AUTHOR_EMAIL?.trim();
  if (envName && envEmail) {
    return { name: envName, email: envEmail };
  }

  const fallbackName = owner?.trim() || 'OpenDesign';
  const fallbackEmail = `${fallbackName}@users.noreply.github.com`;

  try {
    const [{ stdout: cfgName }, { stdout: cfgEmail }] = await Promise.all([
      exec(['config', 'user.name'], { cwd: baseDir, env: gitEnv(env) }),
      exec(['config', 'user.email'], { cwd: baseDir, env: gitEnv(env) }),
    ]);
    const name = cfgName.trim();
    const email = cfgEmail.trim();
    if (name && email) {
      return { name, email };
    }
  } catch {
    // Best-effort: unset or unreadable config — fall through to the fallback.
  }

  return { name: fallbackName, email: fallbackEmail };
}

/**
 * Read → write → read: re-read local and remote state, build the PR branch
 * from the fresh remote base, commit and push, then read the remote branch
 * and PR back and only report success when they match the pushed commit.
 * Every failure names its stage and what already happened.
 */
export async function pushGitRepo(
  options: PushGitRepoOptions,
  input: { id: string; message?: string; confirm?: boolean; dryRun?: boolean; expectedBaseSha?: string },
): Promise<PushGitRepoOutcome> {
  const { db, execImpl, env, fetchImpl, authenticatedIdentity } = options;
  const exec = makeExec(execImpl);
  const envForGit = gitEnv(env);
  const token = (env ?? process.env).OPEN_DESIGN_GITHUB_TOKEN;

  // Read 1 — preflight plan (fetch + local + remote state).
  const planned = await planGitRepoPush(options, input.id);
  if (!planned.ok) return planned;
  const plan = planned.plan;

  const dryRun = input.dryRun !== false;
  const message = input.message?.trim() || 'Update from OpenDesign';

  if (dryRun) {
    return { ok: true, dryRun: true, id: plan.id, plan: { ...plan, message } };
  }

  if (!input.confirm) {
    return {
      ok: false,
      code: 'BAD_INPUT',
      stage: 'preflight',
      message: 'A real push requires confirm: true.',
    };
  }
  if (!token || !token.trim()) {
    return {
      ok: false,
      code: 'TOKEN_MISSING',
      stage: 'preflight',
      message: 'GitHub access token is not configured — nothing was pushed.',
      recovery: 'Configure the GitHub token, then re-check the plan.',
    };
  }
  if (plan.files.length === 0) {
    return {
      ok: false,
      code: 'CLEAN_TREE',
      stage: 'preflight',
      message: 'No changes to push — working tree matches HEAD. Nothing was written.',
    };
  }

  const project = getProject(db, input.id);
  if (!project) {
    return { ok: false, code: 'NOT_FOUND', stage: 'preflight', message: 'Project not found.' };
  }
  const meta = (project.metadata ?? {}) as Record<string, unknown>;
  const gitRepo = meta.gitRepo as { owner?: string; repo?: string } | undefined;
  const baseDir = typeof meta.baseDir === 'string' ? meta.baseDir : null;
  if (!gitRepo?.owner || !gitRepo?.repo || !baseDir) {
    return { ok: false, code: 'NOT_FOUND', stage: 'preflight', message: 'Managed clone directory is missing.' };
  }

  // Read 2 — re-read immediately before writing; abort if the tree or base
  // moved since the plan the user confirmed.
  const fresh = await planGitRepoPush(options, input.id);
  if (!fresh.ok) return fresh;
  const freshPlan = fresh.plan;
  const expected = input.expectedBaseSha?.trim();
  const filesChanged = freshPlan.files.join('\n') !== plan.files.join('\n');
  if (filesChanged || freshPlan.baseSha !== plan.baseSha || (expected && freshPlan.baseSha !== expected)) {
    return {
      ok: false,
      code: 'STALE_PLAN',
      stage: 'preflight',
      message: 'The working tree or base changed since the plan was shown — nothing was pushed.',
      recovery: 'Re-check the plan (the dialog refreshes it), then push again.',
    };
  }

  // Write — build from the fresh remote base, never from a stale local branch.
  let pushedSha = '';
  try {
    await exec(['checkout', '-B', plan.prBranch, `origin/${plan.baseBranch}`], {
      cwd: baseDir,
      env: envForGit,
    });
    await exec(['add', '-A'], { cwd: baseDir, env: envForGit });
    const identity = await resolveCommitIdentity(env, exec, baseDir, gitRepo.owner, authenticatedIdentity);
    const commitEnv = gitEnv(env, {
      GIT_AUTHOR_NAME: identity.name,
      GIT_AUTHOR_EMAIL: identity.email,
      GIT_COMMITTER_NAME: identity.name,
      GIT_COMMITTER_EMAIL: identity.email,
    });
    await exec(['commit', '-m', message], { cwd: baseDir, env: commitEnv });
    const { stdout: headOut } = await exec(['rev-parse', 'HEAD'], { cwd: baseDir, env: envForGit });
    pushedSha = headOut.trim();
    await exec(['push', '--force-with-lease', '-u', 'origin', plan.prBranch], {
      cwd: baseDir,
      env: authEnv(env),
    });
  } catch (error) {
    const detail = normalizeGitError(error);
    const nonFastForward = /non-fast-forward|fetch first|rejected|stale info|remote has objects/i.test(detail);
    return {
      ok: false,
      code: 'PUSH_FAILED',
      stage: 'push',
      ...(pushedSha ? { pushedSha } : {}),
      message: pushedSha
        ? `The commit was made locally (${pushedSha.slice(0, 7)}) but the push to ${plan.prBranch} failed: ${detail}`
        : `Push failed before anything reached GitHub: ${detail}`,
      recovery: nonFastForward
        ? 'The remote branch moved — re-check the plan and push again; only this OpenDesign branch is force-pushed.'
        : 'Check the GitHub connection and retry. Nothing was verified as pushed.',
    };
  }

  // Read 3 — verify the remote branch actually holds the pushed commit.
  let remoteSha: string | null = null;
  try {
    const { stdout } = await exec(
      ['ls-remote', 'origin', `refs/heads/${plan.prBranch}`],
      { cwd: baseDir, env: authEnv(env), timeout: 60_000 },
    );
    remoteSha = parseLsRemote(stdout).get(`refs/heads/${plan.prBranch}`) ?? null;
  } catch {
    remoteSha = null;
  }
  if (!pushedSha || remoteSha !== pushedSha) {
    return {
      ok: false,
      code: 'VERIFY_FAILED',
      stage: 'verify',
      ...(pushedSha ? { pushedSha } : {}),
      ...(remoteSha ? { remoteSha } : {}),
      message: `Pushed locally, but the remote ${plan.prBranch} branch ${
        remoteSha ? `is at ${remoteSha.slice(0, 7)}, not ${pushedSha.slice(0, 7)}` : 'could not be read back'
      } — success is not claimed until the remote matches.`,
      recovery: 'Re-check the plan and push again, or inspect the branch on GitHub.',
    };
  }

  // PR: reuse an existing open PR when one was seen in preflight; otherwise
  // create one, falling back to lookup when GitHub says one already exists.
  let prUrl: string | null = plan.existingPr?.htmlUrl ?? null;
  let prNumber: number | null = plan.existingPr?.number ?? null;
  if (!plan.existingPr) {
    const pr = await githubRequest<{ html_url?: string; number?: number }>(
      'POST',
      `/repos/${gitRepo.owner}/${gitRepo.repo}/pulls`,
      token.trim(),
      {
        base: plan.baseBranch,
        head: plan.prBranch,
        title: message,
        body: [
          'Opened by OpenDesign from a managed checkout.',
          '',
          `Files changed (${plan.files.length}):`,
          ...plan.files.slice(0, 50).map((f) => `- ${f}`),
          plan.files.length > 50 ? `- …and ${plan.files.length - 50} more` : null,
        ]
          .filter(Boolean)
          .join('\n'),
      },
      fetchImpl,
    );
    if (pr.status >= 200 && pr.status < 300 && pr.data && typeof pr.data.html_url === 'string') {
      prUrl = pr.data.html_url;
      prNumber = typeof pr.data.number === 'number' ? pr.data.number : null;
    } else if (pr.status === 422) {
      const existing = await lookupOpenPr(gitRepo.owner, gitRepo.repo, plan.prBranch, token.trim(), fetchImpl);
      if (existing) {
        prUrl = existing.htmlUrl;
        prNumber = existing.number;
      }
    }
    if (!prUrl) {
      return {
        ok: false,
        code: 'PR_CREATION_FAILED',
        stage: 'verify',
        pushedSha,
        remoteSha: remoteSha ?? undefined,
        message: `The branch ${plan.prBranch} was pushed and verified at ${pushedSha.slice(0, 7)}, but GitHub did not accept a pull request.`,
        recovery: 'Open the PR manually from the pushed branch on GitHub.',
      };
    }
  }

  // Verify the PR's head/base match what was pushed.
  const verifiedPr = await lookupOpenPr(gitRepo.owner, gitRepo.repo, plan.prBranch, token.trim(), fetchImpl);
  if (verifiedPr) {
    prUrl = verifiedPr.htmlUrl;
    prNumber = verifiedPr.number;
    if (verifiedPr.headSha && verifiedPr.headSha !== pushedSha) {
      return {
        ok: false,
        code: 'VERIFY_FAILED',
        stage: 'verify',
        pushedSha,
        remoteSha: remoteSha ?? undefined,
        prUrl,
        message: `The remote branch matches (${pushedSha.slice(0, 7)}), but the pull request head is ${verifiedPr.headSha.slice(0, 7)} — not yet updated to the pushed commit.`,
        recovery: 'Refresh the pull request on GitHub, or re-check the plan and push again.',
      };
    }
    if (verifiedPr.baseRef && verifiedPr.baseRef !== plan.baseBranch) {
      return {
        ok: false,
        code: 'VERIFY_FAILED',
        stage: 'verify',
        pushedSha,
        remoteSha: remoteSha ?? undefined,
        prUrl,
        message: `The pull request targets ${verifiedPr.baseRef}, not ${plan.baseBranch}.`,
        recovery: 'Check the pull request on GitHub before merging.',
      };
    }
  } else if (!plan.existingPr) {
    // POST said success but no open PR is visible on re-read.
    return {
      ok: false,
      code: 'VERIFY_FAILED',
      stage: 'verify',
      pushedSha,
      remoteSha: remoteSha ?? undefined,
      ...(prUrl ? { prUrl } : {}),
      message: `The branch was pushed and verified, but no open pull request for ${plan.prBranch} could be read back.`,
      recovery: 'Check the branch on GitHub and open the PR manually if needed.',
    };
  }

  return {
    ok: true,
    dryRun: false,
    id: plan.id,
    plan: { ...plan, message },
    ...(prUrl ? { prUrl } : {}),
    verified: true,
    verification: {
      localSha: pushedSha,
      remoteSha: remoteSha ?? pushedSha,
      prUrl,
      prNumber,
      headSha: verifiedPr?.headSha ?? pushedSha,
    },
  };
}

/**
 * Attach an EXISTING project (one whose files live in a git checkout) to a
 * GitHub repo. The project's `metadata.baseDir` must exist, be an absolute
 * path, and be a git working tree whose origin is the entered repo — the
 * user is committing to that checkout on push, so we never retarget it.
 */
export async function attachGitRepo(
  options: AttachGitRepoOptions,
  input: { id: string; repo: string },
): Promise<AttachGitRepoOutcome> {
  const { db, env, execImpl, now = Date.now } = options;
  const exec = makeExec(execImpl);
  const envForGit = gitEnv(env);

  const parsed = parseRepoInput(input.repo ?? '');
  if (!parsed) {
    return {
      ok: false,
      code: 'BAD_INPUT',
      message: `Not a GitHub repo: expected "owner/repo" or an https://github.com/<owner>/<repo> URL.`,
    };
  }

  const project = getProject(db, input.id);
  if (!project) {
    return { ok: false, code: 'NOT_FOUND', message: `Project ${input.id} not found.` };
  }

  const meta = (project.metadata ?? {}) as Record<string, unknown>;
  const existing = meta.gitRepo as { owner?: string; repo?: string } | undefined;
  if (existing?.owner && existing?.repo) {
    if (existing.owner === parsed.owner && existing.repo === parsed.repo) {
      return {
        ok: true,
        id: project.id,
        gitRepo: { owner: parsed.owner, repo: parsed.repo },
        baseDir: typeof meta.baseDir === 'string' ? meta.baseDir : '',
        alreadyAttached: true,
      };
    }
    return {
      ok: false,
      code: 'ALREADY_ATTACHED',
      message: `Project is already attached to ${existing.owner}/${existing.repo} — unattach it (or pick that repo) before attaching ${parsed.owner}/${parsed.repo}.`,
    };
  }

  const baseDir = typeof meta.baseDir === 'string' ? meta.baseDir : null;
  if (!baseDir || !path.isAbsolute(baseDir)) {
    return {
      ok: false,
      code: 'NO_BASE_DIR',
      message: 'This project is not backed by a git checkout — it has no base directory. Pull a repo fresh with the GitHub pull flow instead.',
    };
  }

  let isInsideWorkTree = false;
  try {
    const { stdout } = await exec(['rev-parse', '--is-inside-work-tree'], {
      cwd: baseDir,
      env: envForGit,
    });
    isInsideWorkTree = stdout.trim().toLowerCase() === 'true';
  } catch {
    isInsideWorkTree = false;
  }
  if (!isInsideWorkTree) {
    return {
      ok: false,
      code: 'NOT_A_CHECKOUT',
      message: 'The project base directory is not a git working tree.',
    };
  }

  let originRepo: ParsedGitRepo | null = null;
  try {
    const { stdout } = await exec(['remote', 'get-url', 'origin'], {
      cwd: baseDir,
      env: envForGit,
    });
    originRepo = parseRepoInput(stdout.trim()) ?? parseSshOrigin(stdout.trim());
  } catch {
    originRepo = null;
  }
  if (!originRepo || originRepo.owner !== parsed.owner || originRepo.repo !== parsed.repo) {
    const actual = originRepo ? `${originRepo.owner}/${originRepo.repo}` : 'an unknown remote';
    return {
      ok: false,
      code: 'ORIGIN_MISMATCH',
      message: `The checkout's origin is ${actual}, not ${parsed.owner}/${parsed.repo}. Attach the checkout to its own origin (or pull fresh) instead.`,
    };
  }

  const newMetadata = {
    ...meta,
    gitRepo: { owner: parsed.owner, repo: parsed.repo },
  };
  try {
    db.prepare(`UPDATE projects SET metadata_json = ?, updated_at = ? WHERE id = ?`).run(
      JSON.stringify(newMetadata),
      now(),
      project.id,
    );
  } catch (error) {
    return {
      ok: false,
      code: 'INTERNAL_ERROR',
      message: `Failed to attach repo: ${normalizeGitError(error)}`,
    };
  }

  return {
    ok: true,
    id: project.id,
    gitRepo: { owner: parsed.owner, repo: parsed.repo },
    baseDir,
    alreadyAttached: false,
  };
}

/** Parse "git@github.com:owner/repo.git" / ssh URL forms (https handled by parseRepoInput). */
function parseSshOrigin(url: string): ParsedGitRepo | null {
  const trimmed = url.trim();
  let m = trimmed.match(/^git@github\.com:([^/]+)\/([^/]+?)(?:\.git)?$/);
  if (m) return { owner: m[1]!, repo: m[2]! };
  m = trimmed.match(/^ssh:\/\/git@github\.com\/([^/]+)\/([^/]+?)(?:\.git)?$/);
  if (m) return { owner: m[1]!, repo: m[2]! };
  return null;
}
