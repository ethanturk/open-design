// Push a managed GitHub checkout as a PR branch on the remote. The dry run is
// the default — a real push only happens after the user sees the plan and
// presses the confirm button.

import { useEffect, useState } from 'react';
import type { ProjectMetadata } from '@open-design/contracts';

interface GitHubPushButtonProps {
  projectId: string;
  gitRepo: NonNullable<ProjectMetadata['gitRepo']>;
  /** Called after a successful push (so the host can refresh the project). */
  onPushed?: (prUrl: string | null) => void | Promise<void>;
}

interface Plan {
  baseBranch: string;
  prBranch: string;
  files: string[];
  baseSha: string;
  message: string;
}

export function GitHubPushButton({ projectId, gitRepo, onPushed }: GitHubPushButtonProps) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<Plan | null>(null);
  const [message, setMessage] = useState('Update from OpenDesign');
  const [error, setError] = useState<string | null>(null);
  const [prUrl, setPrUrl] = useState<string | null>(null);

  async function fetchDryRun() {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/git/repos/${encodeURIComponent(projectId)}/push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dryRun: true, message }),
      });
      const data: any = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        setError(data?.error?.message ?? `Could not read the push plan (${res.status})`);
        setPlan(null);
        return;
      }
      setPlan(data.plan ?? null);
    } catch {
      setError('Could not read the push plan — network error');
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    if (open) void fetchDryRun();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  async function push() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/git/repos/${encodeURIComponent(projectId)}/push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dryRun: false, confirm: true, message }),
      });
      const data: any = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        setError(data?.error?.message ?? `Push failed (${res.status})`);
        return;
      }
      setPrUrl(data.prUrl ?? null);
      setOpen(false);
      void onPushed?.(data.prUrl ?? null);
    } catch {
      setError('Push failed — network error');
    } finally {
      setBusy(false);
    }
  }

  const filesLabel = plan ? `${plan.files.length} file${plan.files.length === 1 ? '' : 's'} changed` : '';

  return (
    <div className="git-push-button">
      {!open ? (
        <button
          type="button"
          className="git-push-button__trigger"
          onClick={() => {
            setError(null);
            setPrUrl(null);
            setOpen(true);
          }}
          data-testid="git-push-button"
        >
          Push to GitHub
        </button>
      ) : (
        <div className="git-push-button__dialog" role="dialog" aria-label="Push to GitHub" data-testid="git-push-dialog">
          <div className="git-push-button__head">
            <strong>Push to GitHub</strong>
            <button type="button" className="git-push-button__close" onClick={() => setOpen(false)} aria-label="Close">
              ×
            </button>
          </div>
          {prUrl ? (
            <div className="git-push-button__pr">
              Pushed. <a href={prUrl} target="_blank" rel="noreferrer">Open pull request</a>
            </div>
          ) : null}
          {loading ? (
            <div className="git-push-button__hint">Reading the managed checkout…</div>
          ) : plan ? (
            <>
              <p className="git-push-button__summary">
                Will create a PR branch <code>{plan.prBranch}</code> off <code>{plan.baseBranch}</code> in{' '}
                <code>{gitRepo.owner}/{gitRepo.repo}</code> — {filesLabel} (base {plan.baseSha.slice(0, 7)}).
              </p>
              {plan.files.length === 0 ? (
                <p className="git-push-button__hint" data-testid="git-push-clean">
                  Working tree matches HEAD — nothing to push.
                </p>
              ) : (
                <ul className="git-push-button__files">
                  {plan.files.slice(0, 12).map((file) => (
                    <li key={file}><code>{file}</code></li>
                  ))}
                  {plan.files.length > 12 ? <li>…and {plan.files.length - 12} more</li> : null}
                </ul>
              )}
              <label className="git-push-button__label" htmlFor="git-push-message">
                Commit message
              </label>
              <input
                id="git-push-message"
                type="text"
                className="git-push-button__input"
                value={message}
                onChange={(event) => setMessage(event.target.value)}
                disabled={busy}
                data-testid="git-push-message"
              />
              {error ? <div className="git-push-button__error" role="alert">{error}</div> : null}
              <button
                type="button"
                className="git-push-button__primary"
                onClick={() => void push()}
                disabled={busy || plan.files.length === 0 || !message.trim()}
                data-testid="git-push-confirm"
              >
                {busy ? 'Pushing…' : 'Push & open PR'}
              </button>
            </>
          ) : (
            <div className="git-push-button__hint">
              {error ?? 'Could not read the plan. Re-open the dialog to retry.'}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
