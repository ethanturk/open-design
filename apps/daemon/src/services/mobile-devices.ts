import { createHash, randomBytes } from 'node:crypto';

export interface MobileDeviceRow {
  id: string;
  ownerSub: string;
  label: string;
  comparisonCode: string;
  status: 'pending' | 'approved' | 'revoked';
  tokenHash: string | null;
  tokenIssuedAt: number | null;
  createdAt: number;
  approvedAt: number | null;
  expiresAt: number;
  lastSeenAt: number | null;
  revokedAt: number | null;
}

const PENDING_TTL_MS = 5 * 60 * 1000;
const DEVICE_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;

export function hashMobileDeviceToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function comparisonCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = randomBytes(6);
  return Array.from(bytes, (byte) => alphabet[byte % alphabet.length]).join('');
}

function rowToDevice(row: any): MobileDeviceRow {
  return {
    id: row.id,
    ownerSub: row.owner_sub,
    label: row.label,
    comparisonCode: row.comparison_code,
    status: row.status,
    tokenHash: row.token_hash ?? null,
    tokenIssuedAt: row.token_issued_at ?? null,
    createdAt: Number(row.created_at),
    approvedAt: row.approved_at == null ? null : Number(row.approved_at),
    expiresAt: Number(row.expires_at),
    lastSeenAt: row.last_seen_at == null ? null : Number(row.last_seen_at),
    revokedAt: row.revoked_at == null ? null : Number(row.revoked_at),
  };
}

export function createMobileDeviceEnrollment(
  db: any,
  input: { ownerSub: string; label: string; now?: number },
): MobileDeviceRow {
  const now = input.now ?? Date.now();
  const device: MobileDeviceRow = {
    id: `dev_${randomBytes(12).toString('hex')}`,
    ownerSub: input.ownerSub,
    label: input.label.slice(0, 80),
    comparisonCode: comparisonCode(),
    status: 'pending',
    tokenHash: null,
    tokenIssuedAt: null,
    createdAt: now,
    approvedAt: null,
    expiresAt: now + PENDING_TTL_MS,
    lastSeenAt: null,
    revokedAt: null,
  };
  db.prepare(`INSERT INTO mobile_devices
    (id, owner_sub, label, comparison_code, status, token_hash, token_issued_at,
     created_at, approved_at, expires_at, last_seen_at, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(device.id, device.ownerSub, device.label, device.comparisonCode, device.status,
      device.tokenHash, device.tokenIssuedAt, device.createdAt, device.approvedAt,
      device.expiresAt, device.lastSeenAt, device.revokedAt);
  return device;
}

export function getMobileDevice(db: any, id: string): MobileDeviceRow | null {
  const row = db.prepare('SELECT * FROM mobile_devices WHERE id = ?').get(id);
  return row ? rowToDevice(row) : null;
}

export function listMobileDevices(db: any, ownerSub: string): MobileDeviceRow[] {
  return db.prepare(`SELECT * FROM mobile_devices
    WHERE owner_sub = ? ORDER BY created_at DESC`).all(ownerSub).map(rowToDevice);
}

export function approveMobileDevice(
  db: any,
  id: string,
  now = Date.now(),
): MobileDeviceRow | null {
  const existing = getMobileDevice(db, id);
  if (!existing || existing.status !== 'pending' || existing.expiresAt <= now) return null;
  const result = db.prepare(`UPDATE mobile_devices
    SET status = 'approved', approved_at = ?, expires_at = ?
    WHERE id = ? AND status = 'pending' AND expires_at > ?`)
    .run(now, now + DEVICE_TOKEN_TTL_MS, id, now);
  return result.changes === 1 ? getMobileDevice(db, id) : null;
}

/**
 * Issue the device token exactly once, when the enrolling device polls after
 * approval. The raw token is returned only here; only its hash is stored.
 */
export function issueMobileDeviceToken(
  db: any,
  id: string,
  now = Date.now(),
): { device: MobileDeviceRow; deviceToken: string } | null {
  const existing = getMobileDevice(db, id);
  if (!existing || existing.status !== 'approved' || existing.expiresAt <= now) return null;
  if (existing.tokenIssuedAt != null) return null;
  const deviceToken = `odm_${randomBytes(32).toString('base64url')}`;
  const result = db.prepare(`UPDATE mobile_devices
    SET token_hash = ?, token_issued_at = ?
    WHERE id = ? AND status = 'approved' AND token_issued_at IS NULL AND expires_at > ?`)
    .run(hashMobileDeviceToken(deviceToken), now, id, now);
  if (result.changes !== 1) return null;
  return { device: getMobileDevice(db, id)!, deviceToken };
}

export function revokeMobileDevice(db: any, id: string, now = Date.now()): MobileDeviceRow | null {
  const result = db.prepare(`UPDATE mobile_devices
    SET status = 'revoked', revoked_at = ?, token_hash = NULL
    WHERE id = ? AND status IN ('pending', 'approved')`).run(now, id);
  return result.changes === 1 ? getMobileDevice(db, id) : null;
}

export function authenticateMobileDeviceToken(
  db: any,
  token: string,
  now = Date.now(),
): MobileDeviceRow | null {
  if (!token.startsWith('odm_')) return null;
  const device = db.prepare('SELECT * FROM mobile_devices WHERE token_hash = ?')
    .get(hashMobileDeviceToken(token));
  if (!device) return null;
  const parsed = rowToDevice(device);
  if (parsed.status !== 'approved' || parsed.expiresAt <= now || !parsed.tokenHash) return null;
  db.prepare('UPDATE mobile_devices SET last_seen_at = ? WHERE id = ?').run(now, parsed.id);
  return { ...parsed, lastSeenAt: now };
}