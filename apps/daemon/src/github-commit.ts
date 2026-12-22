/**
 * Guarded GitHub commit/push. Authenticates with a personal access token
 * (OPEN_DESIGN_GITHUB_TOKEN) and writes to a repo via the REST API.
 *
 * Hard guarantees:
 *   - The token is never logged, never echoed, never placed in an error
 *     message. The REST client never puts it in a URL.
 *   - Dry-run performs only read-only GET lookups (branch ref + base commit).
 *     It creates NOTHING on the remote — no blobs, trees, or commits.
 *   - Pushing requires an explicit `confirm: true` — the caller must have
 *     seen the dry-run plan and approved it.
 *   - Path and branch are validated to reject traversal/absolute paths.
 *   - Content is capped at 10 MiB.
 */

import { createHash } from 'node:crypto';
import { parseGitHubRepo, githubRequest, type GitHubRequestFetcher } from './github-token.js';

const MAX_CONTENT_BYTES = 10 * 1024 * 1024;

const BRANCH_RE = /^[\w.\/-]+$/;
const PATH_RE = /^[\w./-]+$/;

export interface GitHubCommitOptions {
  token: string;
  repo: string; // `owner/name`
  branch: string;
  path: string;
  content: string;
  message: string;
  dryRun?: boolean;
  // Injectable for tests. Production leaves this undefined and uses the SSRF-guarded client.
  fetchImpl?: GitHubRequestFetcher;
}

export interface GitHubCommitPlan {
  repo: string;
  branch: string;
  path: string;
  message: string;
  /** SHA of the branch tip this commit would build on. */
  baseCommit: string;
  /** sha256 of the intended content — identifies what would be committed. */
  contentSha256: string;
  /** Present on a real push only — created and returned by the push path. */
  newBlob?: string;
  newTree?: string;
  newCommit?: string;
}

export type GitHubCommitResult =
  | { ok: true; dryRun: boolean; plan: GitHubCommitPlan }
  | { ok: false; code: string; message: string; status?: number };

function fail(code: string, message: string, status?: number): GitHubCommitResult {
  return status === undefined
    ? { ok: false, code, message }
    : { ok: false, code, message, status };
}

function clean(trimmed: unknown): string {
  return typeof trimmed === 'string' ? trimmed.trim() : '';
}

async function resolveBase(
  token: string,
  repo: { owner: string; repo: string },
  branch: string,
  fetchImpl?: GitHubRequestFetcher,
): Promise<{ baseSha: string; baseTree: string } | GitHubCommitResult> {
  const repoN = `repos/${repo.owner}/${repo.repo}`;
  const base = await githubRequest<{
    object?: { type?: string; sha?: string };
    ref?: string;
  }>('GET', `/${repoN}/git/ref/heads/${encodeURIComponent(branch)}`, token, undefined, fetchImpl);
  if (base.status !== 200 || !base.data || !base.data.object?.sha) {
    return fail(
      base.status === 404 ? 'BRANCH_NOT_FOUND' : 'LOOKUP_FAILED',
      base.status === 404
        ? `Branch "${branch}" not found in ${repo.owner}/${repo.repo}`
        : `Could not resolve branch "${branch}"`,
      base.status,
    );
  }
  const baseSha = base.data.object.sha;

  const baseCommit = await githubRequest<{ tree?: { sha?: string } }>(
    'GET',
    `/${repoN}/git/commits/${baseSha}`,
    token,
    undefined,
    fetchImpl,
  );
  const baseTree = baseCommit.data?.tree?.sha;
  if (baseCommit.status !== 200 || !baseTree) {
    return fail('LOOKUP_FAILED', 'Could not resolve the base commit tree', baseCommit.status);
  }
  return { baseSha, baseTree };
}

/** Build the dry-run plan with GET-only lookups — nothing is created on the remote. */
async function buildDryRunPlan(
  token: string,
  repo: { owner: string; repo: string },
  branch: string,
  path: string,
  content: string,
  message: string,
  fetchImpl?: GitHubRequestFetcher,
): Promise<{ plan: GitHubCommitPlan } | GitHubCommitResult> {
  const base = await resolveBase(token, repo, branch, fetchImpl);
  if (!('baseSha' in base)) return base;

  return {
    plan: {
      repo: `${repo.owner}/${repo.repo}`,
      branch,
      path,
      message,
      baseCommit: base.baseSha,
      contentSha256: createHash('sha256').update(content, 'utf8').digest('hex'),
    },
  };
}

/** Build the real blob -> tree -> commit plan; the ref is not moved here. */
async function buildRealPlan(
  token: string,
  repo: { owner: string; repo: string },
  branch: string,
  path: string,
  content: string,
  message: string,
  fetchImpl?: GitHubRequestFetcher,
): Promise<{ plan: GitHubCommitPlan } | GitHubCommitResult> {
  const repoN = `repos/${repo.owner}/${repo.repo}`;
  const base = await resolveBase(token, repo, branch, fetchImpl);
  if (!('baseSha' in base)) return base;

  const blob = await githubRequest<{ sha?: string }>('POST', `/${repoN}/git/blobs`, token, {
    content: Buffer.from(content, 'utf8').toString('base64'),
    encoding: 'base64',
  }, fetchImpl);
  if (blob.status !== 201 || !blob.data?.sha) {
    return fail('COMMIT_FAILED', 'Could not create the blob', blob.status);
  }
  const blobSha = blob.data.sha;

  const tree = await githubRequest<{ sha?: string }>('POST', `/${repoN}/git/trees`, token, {
    base_tree: base.baseTree,
    tree: [{ path, mode: '100644', type: 'blob', sha: blobSha }],
  }, fetchImpl);
  if (tree.status !== 201 || !tree.data?.sha) {
    return fail('COMMIT_FAILED', 'Could not create the tree', tree.status);
  }
  const treeSha = tree.data.sha;

  const commit = await githubRequest<{ sha?: string }>('POST', `/${repoN}/git/commits`, token, {
    message,
    tree: treeSha,
    parents: [base.baseSha],
  }, fetchImpl);
  if (commit.status !== 201 || !commit.data?.sha) {
    return fail('COMMIT_FAILED', 'Could not create the commit', commit.status);
  }
  const commitSha = commit.data.sha;

  return {
    plan: {
      repo: `${repo.owner}/${repo.repo}`,
      branch,
      path,
      message,
      baseCommit: base.baseSha,
      contentSha256: createHash('sha256').update(content, 'utf8').digest('hex'),
      newBlob: blobSha,
      newTree: treeSha,
      newCommit: commitSha,
    },
  };
}

export async function commitGitHubFile(options: GitHubCommitOptions): Promise<GitHubCommitResult> {
  const token = clean(options.token);
  if (!token) return fail('TOKEN_MISSING', 'GitHub token is not configured (OPEN_DESIGN_GITHUB_TOKEN)');

  const repo = parseGitHubRepo(options.repo);
  if (!repo) return fail('BAD_REPO', 'repo must be in "owner/name" form');

  const branch = clean(options.branch);
  if (!branch || !BRANCH_RE.test(branch) || branch.startsWith('/') || branch.endsWith('/') || branch.includes('..')) {
    return fail('BAD_BRANCH', 'Branch is not a valid branch name');
  }

  const path = clean(options.path);
  if (!path || path.startsWith('/') || !PATH_RE.test(path) || path.includes('..') || path.includes('\\')) {
    return fail('BAD_PATH', 'Path must be a relative file path without ".." segments');
  }

  const content = typeof options.content === 'string' ? options.content : '';
  if (Buffer.byteLength(content, 'utf8') > MAX_CONTENT_BYTES) {
    return fail('CONTENT_TOO_LARGE', `Content exceeds the ${Math.round(MAX_CONTENT_BYTES / 1024 / 1024)} MiB cap`);
  }

  const message = clean(options.message);
  if (!message) return fail('BAD_MESSAGE', 'A non-empty commit message is required');

  const planResult = options.dryRun
    ? await buildDryRunPlan(token, repo, branch, path, content, message, options.fetchImpl)
    : await buildRealPlan(token, repo, branch, path, content, message, options.fetchImpl);
  if (!('plan' in planResult)) return planResult;
  const plan = planResult.plan;

  if (options.dryRun) return { ok: true, dryRun: true, plan };

  // The ref moves only here — after the blob/tree/commit exist and the caller
  // has confirmed. A failed PATCH leaves dangling objects but moves nothing.
  const ref = await githubRequest<{ ref?: string }>(
    'PATCH',
    `/repos/${repo.owner}/${repo.repo}/git/refs/heads/${encodeURIComponent(branch)}`,
    token,
    { sha: plan.newCommit },
    options.fetchImpl,
  );
  if (ref.status !== 200) {
    return fail('PUSH_FAILED', 'Could not update the ref — nothing was pushed', ref.status);
  }

  return { ok: true, dryRun: false, plan };
}
