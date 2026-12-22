import { safeExternalFetch } from './plugins/plugin-asset-cache.js';

export type GitHubRequestFetcher = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Optional personal access token used to authenticate GitHub API access
 * (private repo installs, commit/push). Read from the environment; never
 * logged, never echoed in responses or events.
 */
export function githubTokenFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  return (env.OPEN_DESIGN_GITHUB_TOKEN ?? '').trim();
}

/**
 * Decode a `owner/repo` string into its parts, rejecting anything that is
 * not a plain repository path. Never used to build a URL from user input
 * without validation.
 */
export function parseGitHubRepo(value: unknown): { owner: string; repo: string } | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = /^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+)$/.exec(trimmed);
  if (!match?.[1] || !match[2]) return null;
  return { owner: match[1], repo: match[2] };
}

const GITHUB_API = 'https://api.github.com';

/**
 * Minimal GitHub REST client for the commit/push flow. Uses the same SSRF
 * protection as every other daemon fetch. Never throws on non-2xx; returns a
 * structured result instead so callers can map to stable errors without ever
 * seeing the token. The token is only ever placed in the Authorization
 * header — never in the URL or a body fragment.
 */
export async function githubRequest<T = unknown>(
  method: string,
  path: string,
  token: string,
  body?: unknown,
  fetchImpl?: GitHubRequestFetcher,
): Promise<{ status: number; data: T | null }> {
  const url = `${GITHUB_API}${path}`;
  const request = fetchImpl ?? ((urlArg: string, init: RequestInit) => safeExternalFetch(urlArg, init));
  const response = await request(url, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'Content-Type': 'application/json',
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await response.text();
  let data: unknown = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  return { status: response.status, data: data as T | null };
}
