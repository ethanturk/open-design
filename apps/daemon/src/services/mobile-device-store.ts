/**
 * Additive mobile-device persistence.
 *
 * Device tokens are stored only as SHA-256 hashes. Pending enrollment rows
 * expire after five minutes; approved grants can be revoked independently.
 */
export function migrateMobileDevices(db: any): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mobile_devices (
      id TEXT PRIMARY KEY,
      owner_sub TEXT NOT NULL,
      label TEXT NOT NULL,
      comparison_code TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'revoked')),
      token_hash TEXT,
      token_issued_at INTEGER,
      created_at INTEGER NOT NULL,
      approved_at INTEGER,
      expires_at INTEGER NOT NULL,
      last_seen_at INTEGER,
      revoked_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_mobile_devices_owner_status
      ON mobile_devices(owner_sub, status, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_mobile_devices_token_hash
      ON mobile_devices(token_hash);
  `);
}

/** Personal API keys: hash-only storage, independent of device enrollment. */
export function migrateMobileApiKeys(db: any): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mobile_api_keys (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      key_hash TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER,
      last_seen_at INTEGER,
      revoked_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_mobile_api_keys_hash
      ON mobile_api_keys(key_hash);
  `);
}