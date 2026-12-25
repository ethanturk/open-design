import { createHash, randomBytes, randomUUID } from 'node:crypto';

/**
 * Personal API keys for /api/v1. Issued only from the host (loopback or the
 * daemon API token), stored only as SHA-256 hashes, and revocable
 * independently of device enrollment. The raw key is returned exactly once.
 */
export function hashApiKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export interface MobileApiKeyRow {
  id: string;
  label: string;
  keyHash: string;
  createdAt: number;
  expiresAt: number | null;
  lastSeenAt: number | null;
  revokedAt: number | null;
}

function rowToKey(row: any): MobileApiKeyRow {
  return {
    id: row.id,
    label: row.label,
    keyHash: row.key_hash,
    createdAt: row.created_at,
    expiresAt: row.expires_at ?? null,
    lastSeenAt: row.last_seen_at ?? null,
    revokedAt: row.revoked_at ?? null,
  };
}

export function createMobileApiKey(
  db: any,
  input: { label: string; expiresAt?: number | null },
  now = Date.now(),
): { key: MobileApiKeyRow; apiKey: string } {
  const apiKey = `odk_${randomBytes(32).toString('base64url')}`;
  const row: MobileApiKeyRow = {
    id: `key_${randomUUID()}`,
    label: input.label,
    keyHash: hashApiKey(apiKey),
    createdAt: now,
    expiresAt: input.expiresAt ?? null,
    lastSeenAt: null,
    revokedAt: null,
  };
  db.prepare(`INSERT INTO mobile_api_keys
    (id, label, key_hash, created_at, expires_at, last_seen_at, revoked_at)
    VALUES (?, ?, ?, ?, ?, NULL, NULL)`)
    .run(row.id, row.label, row.keyHash, row.createdAt, row.expiresAt);
  return { key: row, apiKey };
}

export function listMobileApiKeys(db: any): MobileApiKeyRow[] {
  return (db.prepare(`SELECT * FROM mobile_api_keys ORDER BY created_at DESC`).all() as any[])
    .map(rowToKey);
}

export function revokeMobileApiKey(db: any, id: string, now = Date.now()): MobileApiKeyRow | null {
  const result = db.prepare(`UPDATE mobile_api_keys SET revoked_at = ?
    WHERE id = ? AND revoked_at IS NULL`).run(now, id);
  if (result.changes !== 1) return null;
  return db.prepare('SELECT * FROM mobile_api_keys WHERE id = ?').get(id)
    ? rowToKey(db.prepare('SELECT * FROM mobile_api_keys WHERE id = ?').get(id)) : null;
}

export function authenticateMobileApiKey(db: any, key: string, now = Date.now()): MobileApiKeyRow | null {
  if (!key.startsWith('odk_')) return null;
  const row = db.prepare('SELECT * FROM mobile_api_keys WHERE key_hash = ?')
    .get(hashApiKey(key));
  if (!row) return null;
  const parsed = rowToKey(row);
  if (parsed.revokedAt != null) return null;
  if (parsed.expiresAt != null && parsed.expiresAt <= now) return null;
  db.prepare('UPDATE mobile_api_keys SET last_seen_at = ? WHERE id = ?').run(now, parsed.id);
  return parsed;
}

/** Public projection: never includes the hash. */
export function publicApiKey(key: MobileApiKeyRow) {
  return {
    id: key.id,
    label: key.label,
    createdAt: key.createdAt,
    expiresAt: key.expiresAt,
    lastSeenAt: key.lastSeenAt,
    revokedAt: key.revokedAt,
    active: key.revokedAt == null && (key.expiresAt == null || key.expiresAt > Date.now()),
  };
}