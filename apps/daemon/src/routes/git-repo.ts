import type { Express, Request, Response } from 'express';
import type { Database } from 'better-sqlite3';
import {
  authorizeCreatedProjectWorkspace,
  sendCreatedProjectWorkspaceError,
} from '../collab/created-project-workspace.js';
import {
  pullGitRepo,
  pushGitRepo,
  attachGitRepo,
  listManagedGitRepoProjects,
  type PullGitRepoOptions,
  type PushGitRepoOptions,
} from '../git-repo.js';
import { isApiAuthDisabled } from '../api-token-auth.js';

type SqliteDb = Database;

interface GitRepoRouteDeps {
  db: SqliteDb;
  dataDir: string;
  sendApiError: (
    res: Response,
    status: number,
    code: 'BAD_REQUEST' | 'NOT_FOUND' | 'INTERNAL_ERROR',
    message: string,
    init?: { details?: unknown; retryable?: boolean },
  ) => unknown;
  fetchProjectCreationWorkspaceDirectory?: () => Promise<unknown>;
  allowStaticDevWorkspaceContext?: boolean;
}

/**
 * In trusted-proxy mode the Authentik embedded outpost authenticates every
 * request and sets X-authentik-* headers on the forwarded request. Only then
 * are those headers honored — in API-token mode they must not be trusted.
 */
function authentikIdentityFromRequest(
  req: Request,
): { name: string; email: string | null } | null {
  if (!isApiAuthDisabled()) return null;
  const name = req.get('x-authentik-name')?.trim() || req.get('x-authentik-username')?.trim();
  if (!name) return null;
  return { name, email: req.get('x-authentik-email')?.trim() || null };
}

export function registerGitRepoRoutes(app: Express, deps: GitRepoRouteDeps): void {
  const { db, dataDir, sendApiError } = deps;

  // List every managed clone the daemon owns (by design: local, no network).
  app.get('/api/git/repos', (_req: Request, res: Response) => {
    const projects = listManagedGitRepoProjects(db);
    return res.json({
      ok: true,
      repos: projects.map((p) => {
        const meta = (p.metadata ?? {}) as Record<string, unknown>;
        const gitRepo = (meta.gitRepo ?? {}) as Record<string, unknown>;
        return {
          id: p.id,
          name: p.name,
          owner: gitRepo.owner ?? null,
          repo: gitRepo.repo ?? null,
          createdAt: p.createdAt,
          updatedAt: p.updatedAt,
        };
      }),
    });
  });

  // Pull (clone) a repo into the managed root and register it as a project.
  app.post('/api/git/repos', async (req: Request, res: Response) => {
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const repoInput = typeof body.repo === 'string' ? body.repo : '';
    if (!repoInput.trim()) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'repo is required (owner/repo or GitHub URL).');
    }

    // Resolve the create-time workspace context exactly like the folder import.
    const createWorkspace = await authorizeCreatedProjectWorkspace(
      req,
      deps.fetchProjectCreationWorkspaceDirectory as never,
      {},
      deps.allowStaticDevWorkspaceContext === true,
    );
    if (!createWorkspace.ok) {
      return sendCreatedProjectWorkspaceError(res, createWorkspace);
    }

    const options: PullGitRepoOptions = {
      dataDir,
      db,
      workspaceContext: createWorkspace.context ?? null,
    };
    const result = await pullGitRepo(options, { repo: repoInput });

    if (!result.ok) {
      const subcode = result.code;
      if (result.code === 'TOKEN_MISSING') {
        return sendApiError(res, 503, 'INTERNAL_ERROR', result.message, { details: { subcode } });
      }
      if (result.code === 'REPO_NOT_FOUND') {
        return sendApiError(res, 404, 'NOT_FOUND', result.message, { details: { subcode } });
      }
      if (result.code === 'BAD_INPUT') {
        return sendApiError(res, 400, 'BAD_REQUEST', result.message, { details: { subcode } });
      }
      return sendApiError(res, 502, 'INTERNAL_ERROR', result.message, { details: { subcode } });
    }

    return res.json({
      ok: true,
      id: result.id,
      name: result.name,
      dir: result.dir,
      owner: result.owner,
      repo: result.repo,
      branch: result.branch,
      reused: result.reused,
      conversationId: result.conversationId,
      projectId: result.id,
    });
  });

  // Managed-checkout info for a project (metadata only; the file tree is
  // reachable through the project file routes).
  app.get('/api/git/repos/:id', (req: Request, res: Response) => {
    const projectId = typeof req.params.id === 'string' ? req.params.id : '';
    const project = db
      .prepare(`SELECT * FROM projects WHERE id = ?`)
      .get(projectId) as Record<string, unknown> | undefined;
    if (!project) {
      return sendApiError(res, 404, 'NOT_FOUND', 'Project not found.');
    }
    let meta: Record<string, unknown> = {};
    try {
      meta = JSON.parse(String(project.metadata_json ?? '{}')) as Record<string, unknown>;
    } catch {
      meta = {};
    }
    const gitRepo = (meta.gitRepo ?? null) as Record<string, unknown> | null;
    if (!gitRepo) {
      return sendApiError(res, 404, 'NOT_FOUND', 'Project is not backed by a GitHub repo.');
    }
    return res.json({
      ok: true,
      id: project.id,
      name: project.name,
      owner: gitRepo.owner ?? null,
      repo: gitRepo.repo ?? null,
      baseDir: meta.baseDir ?? null,
      createdAt: project.created_at,
      updatedAt: project.updated_at,
    });
  });

  // Attach an existing project (folder-imported, living in a git checkout)
  // to a GitHub repo. Push then operates on that checkout's baseDir.
  app.post('/api/git/repos/:id/attach', async (req: Request, res: Response) => {
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const repoInput = typeof body.repo === 'string' ? body.repo : '';
    const projectId = typeof req.params.id === 'string' ? req.params.id : '';
    if (!repoInput.trim()) {
      return sendApiError(res, 400, 'BAD_REQUEST', 'repo is required (owner/repo or GitHub URL).');
    }

    const result = await attachGitRepo({ dataDir, db }, { id: projectId, repo: repoInput });

    if (!result.ok) {
      const subcode = result.code;
      if (result.code === 'NOT_FOUND') {
        return sendApiError(res, 404, 'NOT_FOUND', result.message, { details: { subcode } });
      }
      if (result.code === 'BAD_INPUT') {
        return sendApiError(res, 400, 'BAD_REQUEST', result.message, { details: { subcode } });
      }
      if (result.code === 'NO_BASE_DIR' || result.code === 'NOT_A_CHECKOUT' || result.code === 'ORIGIN_MISMATCH' || result.code === 'ALREADY_ATTACHED') {
        return sendApiError(res, 409, 'BAD_REQUEST', result.message, { details: { subcode } });
      }
      return sendApiError(res, 502, 'INTERNAL_ERROR', result.message, { details: { subcode } });
    }

    return res.json({
      ok: true,
      id: result.id,
      gitRepo: result.gitRepo,
      baseDir: result.baseDir,
      alreadyAttached: result.alreadyAttached,
    });
  });

  // Push a project's changes to a PR branch on the remote (defaults to dry run).
  app.post('/api/git/repos/:id/push', async (req: Request, res: Response) => {
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};
    const dryRun = body.dryRun !== false;
    const confirm = body.confirm === true;
    const message = typeof body.message === 'string' ? body.message : '';
    const expectedBaseSha = typeof body.expectedBaseSha === 'string' ? body.expectedBaseSha : undefined;
    const projectId = typeof req.params.id === 'string' ? req.params.id : '';

    const options: PushGitRepoOptions = {
      dataDir,
      db,
      authenticatedIdentity: authentikIdentityFromRequest(req),
    };
    const result = await pushGitRepo(options, {
      id: projectId,
      message,
      dryRun,
      confirm,
      ...(expectedBaseSha ? { expectedBaseSha } : {}),
    });

    if (!result.ok) {
      const subcode = result.code;
      const details = {
        subcode,
        stage: result.stage ?? null,
        pushedSha: result.pushedSha ?? null,
        remoteSha: result.remoteSha ?? null,
        prUrl: result.prUrl ?? null,
        recovery: result.recovery ?? null,
      };
      if (result.code === 'TOKEN_MISSING') {
        return sendApiError(res, 503, 'INTERNAL_ERROR', result.message, { details });
      }
      if (result.code === 'NOT_FOUND') {
        return sendApiError(res, 404, 'NOT_FOUND', result.message, { details });
      }
      if (result.code === 'BAD_INPUT') {
        return sendApiError(res, 400, 'BAD_REQUEST', result.message, { details });
      }
      if (result.code === 'CLEAN_TREE' || result.code === 'STALE_PLAN') {
        return sendApiError(res, 409, 'BAD_REQUEST', result.message, { details });
      }
      if (result.code === 'PUSH_FAILED' || result.code === 'PR_CREATION_FAILED' || result.code === 'VERIFY_FAILED') {
        return sendApiError(res, 502, 'INTERNAL_ERROR', result.message, { details });
      }
      return sendApiError(res, 400, 'BAD_REQUEST', result.message, { details });
    }

    return res.json({
      ok: true,
      dryRun: result.dryRun,
      id: result.id,
      plan: result.plan,
      prUrl: result.prUrl ?? null,
      verified: result.verified ?? false,
      verification: result.verification ?? null,
      message: result.dryRun
        ? `Dry run — nothing pushed. Would commit ${result.plan.files.length} file(s) to ${result.plan.prBranch} (base ${result.plan.baseBranch}) in ${result.plan.repo}.`
        : result.verified
          ? `Verified: remote ${result.plan.prBranch} matches the pushed commit.${result.prUrl ? ` PR: ${result.prUrl}` : ''}`
          : `Pushed ${result.plan.files.length} file(s) to ${result.plan.prBranch} in ${result.plan.repo}.`,
    });
  });
}
