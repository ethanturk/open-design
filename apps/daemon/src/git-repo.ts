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

export interface PushPlan {
  id: string;
  repo: string; // owner/repo
  baseBranch: string;
  prBranch: string;
  files: string[];
  baseSha: string;
  message: string;
}

export interface PushGitRepoResult {
  ok: true;
  dryRun: boolean;
  id: string;
  plan: PushPlan;
  prUrl?: string;
}

export interface PushGitRepoError {
  ok: false;
  code:
    | 'BAD_INPUT'
    | 'TOKEN_MISSING'
    | 'NOT_FOUND'
    | 'CLEAN_TREE'
    | 'PUSH_FAILED'
    | 'PR_CREATION_FAILED';
  message: string;
  status?: number;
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

function parsePorcelain(status: string): string[] {
  const files = new Set<string>();
  for (const line of status.split('\n')) {
    if (!line.trim()) continue;
    let file = line.slice(3);
    if (file.includes(' -> ')) file = file.split(' -> ')[1]!;
    file = file.trim();
    if (!file) continue;
    if (file === '.git' || file.startsWith('.git/')) continue;
    files.add(file);
  }
  return [...files].sort();
}

/**
 * Compute the push plan for a project: which files changed vs HEAD, which
 * PR branch to create, and the base the PR targets. Read-only.
 */
export async function planGitRepoPush(
  options: PushGitRepoOptions,
  projectId: string,
): Promise<{ ok: true; plan: PushPlan } | PushGitRepoError> {
  const { db, dataDir, execImpl, env } = options;
  const exec = makeExec(execImpl);
  const envForGit = gitEnv(env);

  const project = getProject(db, projectId);
  if (!project) {
    return { ok: false, code: 'NOT_FOUND', message: `Project ${projectId} not found.` };
  }
  const meta = (project.metadata ?? {}) as Record<string, unknown>;
  const gitRepo = meta.gitRepo as { owner?: string; repo?: string } | undefined;
  if (!gitRepo?.owner || !gitRepo?.repo) {
    return { ok: false, code: 'BAD_INPUT', message: 'Project is not backed by a GitHub repo.' };
  }
  const baseDir = typeof meta.baseDir === 'string' ? meta.baseDir : null;
  if (!baseDir) {
    return { ok: false, code: 'NOT_FOUND', message: 'Managed clone directory is missing.' };
  }
  const repoSlug = `${gitRepo.owner}/${gitRepo.repo}`;

  let baseSha = '';
  let baseBranch = '';
  let changedFiles: string[] = [];
  try {
    const { stdout: sha } = await exec(['rev-parse', 'HEAD'], { cwd: baseDir, env: envForGit });
    baseSha = sha.trim();
    const { stdout: branchOut } = await exec(
      ['rev-parse', '--abbrev-ref', 'origin/HEAD'],
      { cwd: baseDir, env: envForGit },
    );
    baseBranch = branchOut.trim().replace(/^origin\//, '');
    const { stdout: status } = await exec(
      ['status', '--porcelain', '--untracked-files=all'],
      { cwd: baseDir, env: envForGit },
    );
    changedFiles = parsePorcelain(status);
  } catch (error) {
    return {
      ok: false,
      code: 'NOT_FOUND',
      message: `Managed clone is unusable: ${normalizeGitError(error)}`,
    };
  }

  if (!baseBranch) baseBranch = 'main';

  const prBranch = `od/${projectId.slice(0, 8)}`;
  return {
    ok: true,
    plan: {
      id: projectId,
      repo: repoSlug,
      baseBranch,
      prBranch,
      files: changedFiles,
      baseSha,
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
 * Create a PR branch off HEAD, commit the working tree changes onto it, push,
 * and open a GitHub pull request against the default branch.
 */
export async function pushGitRepo(
  options: PushGitRepoOptions,
  input: { id: string; message?: string; confirm?: boolean; dryRun?: boolean },
): Promise<PushGitRepoOutcome> {
  const { dataDir, db, execImpl, env, fetchImpl, authenticatedIdentity } = options;
  const exec = makeExec(execImpl);
  const envForGit = gitEnv(env);
  const token = (env ?? process.env).OPEN_DESIGN_GITHUB_TOKEN;

  const planned = await planGitRepoPush(options, input.id);
  if (!planned.ok) return planned;
  const plan = planned.plan;

  const dryRun = input.dryRun !== false;
  const message = input.message?.trim() || 'Update from OpenDesign';

  if (dryRun) {
    return { ok: true, dryRun: true, id: plan.id, plan: { ...plan, message } };
  }

  if (!input.confirm) {
    return { ok: false, code: 'BAD_INPUT', message: 'A real push requires confirm: true.' };
  }
  if (!token || !token.trim()) {
    return { ok: false, code: 'TOKEN_MISSING', message: 'GitHub access token is not configured.' };
  }
  if (plan.files.length === 0) {
    return {
      ok: false,
      code: 'CLEAN_TREE',
      message: 'No changes to push — working tree matches HEAD.',
    };
  }

  const project = getProject(db, input.id);
  if (!project) {
    return { ok: false, code: 'NOT_FOUND', message: 'Project not found.' };
  }
  const meta = (project.metadata ?? {}) as Record<string, unknown>;
  const gitRepo = meta.gitRepo as { owner?: string; repo?: string } | undefined;
  const baseDir = typeof meta.baseDir === 'string' ? meta.baseDir : null;
  if (!gitRepo?.owner || !gitRepo?.repo || !baseDir) {
    return { ok: false, code: 'NOT_FOUND', message: 'Managed clone directory is missing.' };
  }

  try {
    const { stdout: existing } = await exec(['branch', '--list', plan.prBranch], {
      cwd: baseDir,
      env: envForGit,
    });
    if (existing.trim()) {
      await exec(['checkout', plan.prBranch], { cwd: baseDir, env: envForGit });
    } else {
      await exec(['checkout', '-b', plan.prBranch], { cwd: baseDir, env: envForGit });
    }

    await exec(['add', '-A'], { cwd: baseDir, env: envForGit });
    const identity = await resolveCommitIdentity(env, exec, baseDir, gitRepo.owner, authenticatedIdentity);
    const commitEnv = gitEnv(env, {
      GIT_AUTHOR_NAME: identity.name,
      GIT_AUTHOR_EMAIL: identity.email,
      GIT_COMMITTER_NAME: identity.name,
      GIT_COMMITTER_EMAIL: identity.email,
    });
    await exec(['commit', '-m', message], { cwd: baseDir, env: commitEnv });
    await exec(['push', '-u', 'origin', plan.prBranch], { cwd: baseDir, env: authEnv(env) });

    const pr = await githubRequest<{ html_url?: string }>(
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
    if (
      pr.status >= 200 &&
      pr.status < 300 &&
      pr.data &&
      typeof pr.data === 'object' &&
      'html_url' in pr.data
    ) {
      return {
        ok: true,
        dryRun: false,
        id: plan.id,
        plan: { ...plan, message },
        prUrl: String((pr.data as { html_url?: string }).html_url),
      };
    }
    return {
      ok: false,
      code: 'PR_CREATION_FAILED',
      message: `GitHub did not accept the pull request (status ${pr.status}). The branch was pushed — open the PR manually at the repo.`,
      status: pr.status,
    };
  } catch (error) {
    return {
      ok: false,
      code: 'PUSH_FAILED',
      message: `Push failed: ${normalizeGitError(error)}`,
    };
  }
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
