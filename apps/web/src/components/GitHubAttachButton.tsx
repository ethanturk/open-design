// Connect an EXISTING project (folder-imported, living in a git checkout)
// to a GitHub repo. The daemon verifies the base directory is a real git
// working tree whose origin matches the entered repo, then stamps
// metadata.gitRepo. Once connected, this renders as the push button.

import { useState } from 'react';
import { GitHubPushButton } from './GitHubPushButton';

interface GitHubAttachButtonProps {
  projectId: string;
}

export function GitHubAttachButton({ projectId }: GitHubAttachButtonProps) {
  const [open, setOpen] = useState(false);
  const [repo, setRepo] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attached, setAttached] = useState<{ owner: string; repo: string } | null>(null);

  async function connect() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/git/repos/${encodeURIComponent(projectId)}/attach`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ repo }),
      });
      const data: any = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        setError(data?.error?.message ?? `Could not connect the repo (${res.status})`);
        return;
      }
      setAttached(data.gitRepo ?? null);
    } catch {
      setError('Could not connect the repo — network error');
    } finally {
      setBusy(false);
    }
  }

  if (attached) {
    return <GitHubPushButton projectId={projectId} gitRepo={attached} />;
  }

  return (
    <div className="git-push-button">
      {!open ? (
        <button
          type="button"
          className="git-push-button__trigger"
          onClick={() => {
            setError(null);
            setOpen(true);
          }}
          data-testid="git-attach-button"
        >
          Connect GitHub
        </button>
      ) : (
        <div className="git-push-button__dialog" role="dialog" aria-label="Connect GitHub repo" data-testid="git-attach-dialog">
          <div className="git-push-button__head">
            <strong>Connect a GitHub repo</strong>
            <button type="button" className="git-push-button__close" onClick={() => setOpen(false)} aria-label="Close">
              ×
            </button>
          </div>
          <p className="git-push-button__summary">
            This project is already a git checkout. Connecting lets you push its changes as a PR branch.
            The checkout&apos;s origin must match the repo you enter — nothing here is cloned or copied.
          </p>
          <label className="git-push-button__label" htmlFor="git-attach-repo">
            Repo
          </label>
          <input
            id="git-attach-repo"
            type="text"
            className="git-push-button__input"
            value={repo}
            onChange={(event) => setRepo(event.target.value)}
            placeholder="owner/repo or https://github.com/owner/repo"
            disabled={busy}
            data-testid="git-attach-input"
          />
          {error ? <div className="git-push-button__error" role="alert">{error}</div> : null}
          <button
            type="button"
            className="git-push-button__primary"
            onClick={() => void connect()}
            disabled={busy || !repo.trim()}
            data-testid="git-attach-confirm"
          >
            {busy ? 'Connecting…' : 'Connect'}
          </button>
        </div>
      )}
    </div>
  );
}
