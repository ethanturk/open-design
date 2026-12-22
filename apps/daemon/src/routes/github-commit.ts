import type { Express, Request, Response } from 'express';
import { githubTokenFromEnv } from '../github-token.js';
import { commitGitHubFile } from '../github-commit.js';

interface GitHubCommitRouteDeps {
  sendApiError: (
    res: Response,
    status: number,
    code: 'BAD_REQUEST' | 'NOT_FOUND' | 'PAYLOAD_TOO_LARGE' | 'INTERNAL_ERROR',
    message: string,
    init?: { details?: unknown },
  ) => unknown;
}


/**
 * POST /api/github/commit
 *
 * Guarded GitHub commit/push via a personal access token. Dry-run is the
 * default: it returns the exact plan (blob/tree/commit/ref) without pushing.
 * A real push requires confirm: true AND dryRun: false, so the caller must
 * have seen the dry-run plan and approved it. The token lives only in the
 * environment and is never logged, echoed, or returned.
 */
export function registerGitHubCommitRoutes(app: Express, deps: GitHubCommitRouteDeps): void {
  app.post('/api/github/commit', async (req: Request, res: Response) => {
    const body = req.body && typeof req.body === 'object' ? (req.body as Record<string, unknown>) : {};

    const dryRun = body.dryRun !== false;
    const confirm = body.confirm === true;

    if (!dryRun && !confirm) {
      return deps.sendApiError(res, 400, 'BAD_REQUEST', 'A real push requires confirm: true and dryRun: false', {
        details: { subcode: 'CONFIRM_REQUIRED' },
      });
    }

    const result = await commitGitHubFile({
      token: githubTokenFromEnv(),
      repo: typeof body.repo === 'string' ? body.repo : '',
      branch: typeof body.branch === 'string' ? body.branch : '',
      path: typeof body.path === 'string' ? body.path : '',
      content: typeof body.content === 'string' ? body.content : '',
      message: typeof body.message === 'string' ? body.message : '',
      dryRun,
    });

    if (!result.ok) {
      const subcode = result.code;
      if (result.code === 'TOKEN_MISSING') {
        return deps.sendApiError(res, 503, 'INTERNAL_ERROR', result.message, { details: { subcode } });
      }
      if (result.code === 'BRANCH_NOT_FOUND' || result.code === 'LOOKUP_FAILED') {
        return deps.sendApiError(res, result.code === 'BRANCH_NOT_FOUND' ? 404 : 502, 'NOT_FOUND', result.message, {
          details: { subcode, ...(result.status !== undefined ? { status: result.status } : {}) },
        });
      }
      if (result.code === 'CONTENT_TOO_LARGE') {
        return deps.sendApiError(res, 413, 'PAYLOAD_TOO_LARGE', result.message, { details: { subcode } });
      }
      if (result.code === 'PUSH_FAILED' || result.code === 'COMMIT_FAILED') {
        return deps.sendApiError(res, 502, 'INTERNAL_ERROR', result.message, {
          details: { subcode, ...(result.status !== undefined ? { status: result.status } : {}) },
        });
      }
      return deps.sendApiError(res, 400, 'BAD_REQUEST', result.message, { details: { subcode } });
    }

    return res.json({
      ok: true,
      dryRun: result.dryRun,
      plan: result.plan,
      message: result.dryRun
        ? `Dry run — nothing pushed. Would commit ${result.plan.path} to ${result.plan.branch} in ${result.plan.repo} (base ${result.plan.baseCommit.slice(0, 7)}, sha256 ${result.plan.contentSha256.slice(0, 12)}…) with message "${result.plan.message}".`
        : `Committed ${result.plan.path} to ${result.plan.branch} in ${result.plan.repo} (commit ${result.plan.newCommit}).`,
    });
  });
}
