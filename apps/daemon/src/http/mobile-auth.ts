import { RequestHandler } from 'express';
import {
  apiTokenAuthorizationMatches,
  apiTokenFromEnv,
} from '../api-token-auth.js';
import { authenticateMobileDeviceToken } from '../services/mobile-devices.js';
import { authenticateMobileApiKey } from '../services/mobile-api-keys.js';

export interface MobileOidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  ownerSub: string;
  introspectionUrl: string;
}

export function mobileOidcConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): MobileOidcConfig | null {
  const issuer = (env.OD_MOBILE_OIDC_ISSUER ?? '').trim().replace(/\/+$/, '');
  const clientId = (env.OD_MOBILE_OIDC_CLIENT_ID ?? '').trim();
  const clientSecret = (env.OD_MOBILE_OIDC_CLIENT_SECRET ?? '').trim();
  const ownerSub = (env.OD_MOBILE_OIDC_OWNER_SUB ?? '').trim();
  if (!issuer || !clientId || !clientSecret || !ownerSub) return null;
  return {
    issuer,
    clientId,
    clientSecret,
    ownerSub,
    introspectionUrl:
      (env.OD_MOBILE_OIDC_INTROSPECTION_URL ?? '').trim() ||
      `${issuer}/token/introspect/`,
  };
}

export interface OidcOwner {
  sub: string;
}

/**
 * Verify an Authentik access token by introspection. The daemon holds the
 * confidential client secret; devices only ever hold a public-client access
 * token. Fails closed when OIDC is unconfigured or the token is not the
 * pinned owner.
 */
export async function verifyOidcOwner(
  config: MobileOidcConfig,
  accessToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<OidcOwner | null> {
  if (!accessToken) return null;
  const body = new URLSearchParams({ token: accessToken });
  let response: Response;
  try {
    response = await fetchImpl(config.introspectionUrl, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${config.clientId}:${config.clientSecret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return null;
  }
  if (!response.ok) return null;
  const data = (await response.json().catch(() => null)) as Record<string, unknown> | null;
  if (!data || data.active !== true) return null;
  if (data.sub !== config.ownerSub) return null;
  const exp = typeof data.exp === 'number' ? data.exp : null;
  if (exp != null && exp * 1000 <= Date.now()) return null;
  if (Array.isArray(data.aud) && data.aud.length > 0) {
    const audiences = data.aud.map(String);
    if (!audiences.includes(config.clientId) && !audiences.includes('opendesign')) return null;
  }
  return { sub: config.ownerSub };
}

export function bearerToken(req: { headers: Record<string, unknown> }): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
  return match?.[1] ?? null;
}

export function isLoopbackPeer(req: { socket?: { remoteAddress?: string } }): boolean {
  const address = req.socket?.remoteAddress ?? '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

/** Host approval: loopback peer, or the daemon API token. Never a device token. */
export function requireHostApproval(
  req: Parameters<RequestHandler>[0],
  res: Parameters<RequestHandler>[1],
  next: Parameters<RequestHandler>[2],
): void {
  if (isLoopbackPeer(req as { socket?: { remoteAddress?: string } })) return next();
  const token = apiTokenFromEnv();
  const header = req.headers.authorization;
  if (token && typeof header === 'string' && apiTokenAuthorizationMatches(header, token)) {
    return next();
  }
  res.status(403).json({
    error: { code: 'HOST_APPROVAL_REQUIRED', message: 'device approval requires the local host' },
  });
}

/** Authenticate an approved device grant or a personal API key (odk_). */
export function createRequireDeviceToken(db: any): RequestHandler {
  return (req, res, next) => {
    const token = bearerToken(req);
    const device = token ? authenticateMobileDeviceToken(db, token) : null;
    if (device) {
      (req as any).mobileDevice = device;
      return next();
    }
    const apiKey = token ? authenticateMobileApiKey(db, token) : null;
    if (!apiKey) {
      res.status(401).json({
        error: { code: 'DEVICE_TOKEN_INVALID', message: 'a valid approved device token or API key is required' },
      });
      return;
    }
    (req as any).mobileApiKey = apiKey;
    next();
  };
}