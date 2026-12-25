import { useCallback, useEffect, useState } from 'react';
import styles from './ApiKeysSection.module.css';

interface ApiKey {
  id: string;
  label: string;
  createdAt: number;
  expiresAt: number | null;
  lastSeenAt: number | null;
  revokedAt: number | null;
  active: boolean;
}

async function api<T>(path: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  if (!resp.ok) {
    const body = await resp.json().catch(() => null) as { error?: { message?: string } } | null;
    throw new Error(body?.error?.message ?? `Request failed (${resp.status})`);
  }
  return resp.json() as Promise<T>;
}

function fmt(ts: number | null): string {
  return ts == null ? '—' : new Date(ts).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export function ApiKeysSection(): JSX.Element {
  const [keys, setKeys] = useState<ApiKey[]>([]);
  const [label, setLabel] = useState('');
  const [expiry, setExpiry] = useState('never');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [fresh, setFresh] = useState<{ label: string; apiKey: string } | null>(null);

  const refresh = useCallback(async () => {
    try {
      const data = await api<{ items: ApiKey[] }>('/api/v1/api-keys');
      setKeys(data.items);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load API keys');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  async function create(): Promise<void> {
    if (!label.trim()) return;
    setError(null);
    try {
      const expiresAt = expiry === 'never'
        ? undefined
        : Date.now() + (expiry === '30' ? 30 : 90) * 24 * 60 * 60 * 1000;
      const created = await api<ApiKey & { apiKey: string }>('/api/v1/api-keys', {
        method: 'POST',
        body: JSON.stringify({ label: label.trim(), ...(expiresAt ? { expiresAt } : {}) }),
      });
      setFresh({ label: created.label, apiKey: created.apiKey });
      setLabel('');
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to create API key');
    }
  }

  async function revoke(id: string): Promise<void> {
    setError(null);
    try {
      await api(`/api/v1/api-keys/${id}`, { method: 'DELETE' });
      await refresh();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to revoke API key');
    }
  }

  return (
    <section className="settings-section">
      <p className={styles.pageDesc}>
        API keys let your phone or scripts call the mobile API directly, without
        device enrollment. Send a key as{' '}
        <code>Authorization: Bearer odk_…</code>. Keys are shown once at creation;
        only a hash is stored, and each key can be revoked independently.
      </p>

      {error ? <p className={styles.error} role="alert">{error}</p> : null}

      {fresh ? (
        <div className={styles.fresh} role="status">
          <strong>Key for “{fresh.label}” — copy it now, it won’t be shown again.</strong>
          <div className={styles.keyRow}>
            <code className={styles.keyValue}>{fresh.apiKey}</code>
            <button
              type="button"
              className={styles.button}
              onClick={() => { void navigator.clipboard?.writeText(fresh.apiKey); }}
            >
              Copy
            </button>
          </div>
          <button type="button" className={styles.button} onClick={() => setFresh(null)}>
            Dismiss
          </button>
        </div>
      ) : null}

      <form
        className={styles.createRow}
        onSubmit={(e) => { e.preventDefault(); void create(); }}
      >
        <input
          className={styles.input}
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          placeholder="Label, e.g. iPhone"
          aria-label="API key label"
        />
        <select
          className={styles.input}
          value={expiry}
          onChange={(e) => setExpiry(e.target.value)}
          aria-label="Key expiry"
        >
          <option value="never">Never expires</option>
          <option value="30">Expires in 30 days</option>
          <option value="90">Expires in 90 days</option>
        </select>
        <button type="submit" className={styles.button} disabled={!label.trim()}>
          Create key
        </button>
      </form>

      {loading ? (
        <p className={styles.pageDesc}>Loading…</p>
      ) : keys.length === 0 ? (
        <p className={styles.pageDesc}>No API keys yet.</p>
      ) : (
        <ul className={styles.list}>
          {keys.map((key) => (
            <li key={key.id} className={styles.row}>
              <span className={styles.rowText}>
                <strong>{key.label}</strong>
                <small>
                  Created {fmt(key.createdAt)} · Last used {fmt(key.lastSeenAt)}
                  {key.expiresAt ? ` · Expires ${fmt(key.expiresAt)}` : ''}
                </small>
              </span>
              <span className={styles.rowActions}>
                <span className={key.active ? styles.active : styles.revoked}>
                  {key.active ? 'Active' : key.revokedAt ? 'Revoked' : 'Expired'}
                </span>
                {key.active ? (
                  <button type="button" className={styles.button} onClick={() => void revoke(key.id)}>
                    Revoke
                  </button>
                ) : null}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}