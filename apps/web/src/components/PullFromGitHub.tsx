// Pull a GitHub repo into a managed checkout and open it as a project.
// The managed clone lives under the daemon's data root; the project's files
// are read/written through the existing file routes. Private repos work when
// the daemon is configured with an access token (never entered here).

import { useState } from 'react';

interface PullFromGitHubProps {
  /** Called after a successful pull with the new project id. */
  onOpened?: (projectId: string) => void | Promise<void>;
}

export function PullFromGitHub({ onOpened }: PullFromGitHubProps) {
  const [repo, setRepo] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function pull() {
    const value = repo.trim();
    if (!value || busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/git/repos', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repo: value }),
      });
      const data: any = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        setError(data?.error?.message ?? `Pull failed (${res.status})`);
        return;
      }
      setRepo('');
      void onOpened?.(data.id);
    } catch {
      setError('Pull failed — network error');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="pull-from-github" role="group" aria-label="Pull a GitHub repo">
      <label className="pull-from-github__label" htmlFor="pull-from-github-input">
        Pull a GitHub repo
      </label>
      <div className="pull-from-github__row">
        <input
          id="pull-from-github-input"
          type="text"
          className="pull-from-github__input"
          value={repo}
          placeholder="owner/repo or https://github.com/owner/repo"
          onChange={(event) => setRepo(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void pull();
          }}
          disabled={busy}
          autoComplete="off"
          spellCheck={false}
          data-testid="pull-from-github-input"
        />
        <button
          type="button"
          className="pull-from-github__button"
          onClick={() => void pull()}
          disabled={busy || !repo.trim()}
          data-testid="pull-from-github-button"
        >
          {busy ? 'Pulling…' : 'Pull'}
        </button>
      </div>
      {error ? (
        <div className="pull-from-github__error" role="alert">
          {error}
        </div>
      ) : (
        <div className="pull-from-github__hint">
          Cloned into the managed root; the project opens with its files. Private repos need the daemon
          to have a GitHub token configured.
        </div>
      )}
    </div>
  );
}
