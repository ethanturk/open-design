// Push a managed GitHub checkout as a PR branch on the remote. The flow is
// read → write → read: a dry run fetches and reads local + remote state first,
// a real push re-reads before writing, then verifies the remote branch and PR
// before reporting success. The dialog stays open on both success and failure
// so the stage, cause, and recovery are visible.

import { useEffect, useState } from 'react';
import type { ProjectMetadata } from '@open-design/contracts';

interface GitHubPushButtonProps {
  projectId: string;
  gitRepo: NonNullable<ProjectMetadata['gitRepo']>;
  /** Called after a verified push (so the host can refresh the project). */
  onPushed?: (prUrl: string | null) => void | Promise<void>;
}

type FileStatus = 'added' | 'modified' | 'deleted' | 'renamed';

interface PlanChange {
  path: string;
  status: FileStatus;
}

interface Plan {
  baseBranch: string;
  prBranch: string;
  files: string[];
  changes: PlanChange[];
  counts: Record<FileStatus, number>;
  baseSha: string;
  remoteBaseSha: string | null;
  remoteBranchSha: string | null;
  remoteBranchExists: boolean;
  existingPr: { number: number; htmlUrl: string; headSha: string; baseRef: string } | null;
  fetched: boolean;
  warnings: string[];
  message: string;
}

interface PushErrorInfo {
  message: string;
  stage: 'preflight' | 'push' | 'verify' | null;
  subcode: string | null;
  pushedSha: string | null;
  remoteSha: string | null;
  prUrl: string | null;
  recovery: string | null;
}

interface Verification {
  localSha: string;
  remoteSha: string;
  prUrl: string | null;
  prNumber: number | null;
  headSha: string | null;
}

type Phase = 'idle' | 'reading' | 'ready' | 'pushing' | 'done' | 'failed';

const STATUS_LABEL: Record<FileStatus, string> = {
  added: 'Added',
  modified: 'Modified',
  deleted: 'Deleted',
  renamed: 'Renamed',
};

function stageState(phase: Phase, stage: 'reading' | 'pushing' | 'verifying'): 'done' | 'active' | 'pending' | 'failed' {
  if (phase === 'failed') return 'failed';
  if (stage === 'reading') return phase === 'reading' ? 'active' : 'done';
  if (stage === 'pushing') return phase === 'pushing' ? 'active' : phase === 'done' ? 'done' : 'pending';
  return phase === 'pushing' ? 'active' : phase === 'done' ? 'done' : 'pending';
}

export function GitHubPushButton({ projectId, gitRepo, onPushed }: GitHubPushButtonProps) {
  const [open, setOpen] = useState(false);
  const [phase, setPhase] = useState<Phase>('idle');
  const [plan, setPlan] = useState<Plan | null>(null);
  const [message, setMessage] = useState('Update from OpenDesign');
  const [error, setError] = useState<PushErrorInfo | null>(null);
  const [verification, setVerification] = useState<Verification | null>(null);
  const [showAllFiles, setShowAllFiles] = useState(false);

  const repoUrl = `https://github.com/${gitRepo.owner}/${gitRepo.repo}`;

  async function fetchPlan() {
    setPhase('reading');
    setError(null);
    setVerification(null);
    setShowAllFiles(false);
    try {
      const res = await fetch(`/api/git/repos/${encodeURIComponent(projectId)}/push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ dryRun: true, message }),
      });
      const data: any = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        setError({
          message: data?.error?.message ?? `Could not read the push plan (${res.status})`,
          stage: data?.error?.details?.stage ?? null,
          subcode: data?.error?.details?.subcode ?? null,
          pushedSha: data?.error?.details?.pushedSha ?? null,
          remoteSha: data?.error?.details?.remoteSha ?? null,
          prUrl: data?.error?.details?.prUrl ?? null,
          recovery: data?.error?.details?.recovery ?? 'Re-open the dialog to retry the read.',
        });
        setPlan(null);
        setPhase('failed');
        return;
      }
      setPlan(data.plan ?? null);
      setPhase('ready');
    } catch {
      setError({
        message: 'Could not read the push plan — network error',
        stage: null,
        subcode: null,
        pushedSha: null,
        remoteSha: null,
        prUrl: null,
        recovery: 'Check your connection and retry.',
      });
      setPlan(null);
      setPhase('failed');
    }
  }

  useEffect(() => {
    if (open) void fetchPlan();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  async function push() {
    if (phase === 'pushing' || !plan) return;
    setPhase('pushing');
    setError(null);
    try {
      const res = await fetch(`/api/git/repos/${encodeURIComponent(projectId)}/push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          dryRun: false,
          confirm: true,
          message,
          expectedBaseSha: plan.baseSha,
        }),
      });
      const data: any = await res.json().catch(() => null);
      if (!res.ok || !data?.ok) {
        setError({
          message: data?.error?.message ?? `Push failed (${res.status})`,
          stage: data?.error?.details?.stage ?? null,
          subcode: data?.error?.details?.subcode ?? null,
          pushedSha: data?.error?.details?.pushedSha ?? null,
          remoteSha: data?.error?.details?.remoteSha ?? null,
          prUrl: data?.error?.details?.prUrl ?? null,
          recovery: data?.error?.details?.recovery ?? 'Re-check the plan and try again.',
        });
        setPhase('failed');
        return;
      }
      if (data.verified && data.verification) {
        setVerification(data.verification as Verification);
        setPhase('done');
        void onPushed?.(data.prUrl ?? null);
      } else {
        setError({
          message: 'The push response was not verified — success is not claimed.',
          stage: 'verify',
          subcode: 'UNVERIFIED',
          pushedSha: null,
          remoteSha: null,
          prUrl: data.prUrl ?? null,
          recovery: 'Re-check the plan and push again, or inspect the branch on GitHub.',
        });
        setPhase('failed');
      }
    } catch {
      setError({
        message: 'Push failed — network error. The remote state is unknown.',
        stage: 'push',
        subcode: null,
        pushedSha: null,
        remoteSha: null,
        prUrl: null,
        recovery: 'Re-check the plan before retrying — the push may already have happened.',
      });
      setPhase('failed');
    }
  }

  function close() {
    setOpen(false);
    setPhase('idle');
    setPlan(null);
    setError(null);
    setVerification(null);
  }

  const busy = phase === 'reading' || phase === 'pushing';
  const stages: Array<{ key: 'reading' | 'pushing' | 'verifying'; label: string }> = [
    { key: 'reading', label: 'Reading local changes & checking remote' },
    { key: 'pushing', label: 'Pushing' },
    { key: 'verifying', label: 'Verifying remote branch & PR' },
  ];

  const grouped = (['added', 'modified', 'deleted', 'renamed'] as FileStatus[]).map((status) => ({
    status,
    items: (plan?.changes ?? []).filter((c) => c.status === status),
  })).filter((g) => g.items.length > 0);

  return (
    <div className="git-push-button">
      {!open ? (
        <button
          type="button"
          className="git-push-button__trigger"
          onClick={() => setOpen(true)}
          data-testid="git-push-button"
        >
          Push to GitHub
        </button>
      ) : (
        <div className="git-push-button__dialog" role="dialog" aria-label="Push to GitHub" data-testid="git-push-dialog">
          <div className="git-push-button__head">
            <strong>Push to GitHub</strong>
            <button type="button" className="git-push-button__close" onClick={close} aria-label="Close">
              ×
            </button>
          </div>

          <ol className="git-push-button__stages" aria-label="Push stages">
            {stages.map(({ key, label }) => {
              const state = stageState(phase, key);
              return (
                <li key={key} className={`git-push-button__stage git-push-button__stage--${state}`} data-testid={`git-push-stage-${key}`}>
                  <span className="git-push-button__stage-dot" aria-hidden="true">{state === 'done' ? '✓' : state === 'failed' ? '!' : state === 'active' ? '…' : '·'}</span>
                  {label}
                </li>
              );
            })}
          </ol>

          {plan ? (
            <>
              <p className="git-push-button__summary">
                Will update branch <code>{plan.prBranch}</code> from <code>{plan.baseBranch}</code> in{' '}
                <code>{gitRepo.owner}/{gitRepo.repo}</code> — {plan.files.length} file{plan.files.length === 1 ? '' : 's'} (base {plan.baseSha.slice(0, 7)}
                {plan.remoteBaseSha ? `, remote ${plan.remoteBaseSha.slice(0, 7)}` : ''}).
              </p>
              {plan.remoteBranchExists ? (
                <p className="git-push-button__hint">Remote branch already exists at {plan.remoteBranchSha?.slice(0, 7) ?? 'unknown'} — it will be updated, not recreated.</p>
              ) : null}
              {plan.existingPr ? (
                <p className="git-push-button__hint">
                  Open PR #{plan.existingPr.number} will be updated: <a href={plan.existingPr.htmlUrl} target="_blank" rel="noreferrer">view pull request</a>
                </p>
              ) : null}
              {plan.warnings.map((warning) => (
                <p key={warning} className="git-push-button__warning" role="status">{warning}</p>
              ))}

              {plan.files.length === 0 ? (
                <p className="git-push-button__hint" data-testid="git-push-clean">
                  Working tree matches HEAD — nothing to push.
                </p>
              ) : (
                <div className="git-push-button__groups">
                  {grouped.map(({ status, items }) => (
                    <div key={status} className="git-push-button__group">
                      <div className="git-push-button__group-head">{STATUS_LABEL[status]} · {items.length}</div>
                      <ul className="git-push-button__files">
                        {(showAllFiles ? items : items.slice(0, 12)).map((change) => (
                          <li key={change.path}><code>{change.path}</code></li>
                        ))}
                      </ul>
                      {items.length > 12 && !showAllFiles ? (
                        <button type="button" className="git-push-button__more" onClick={() => setShowAllFiles(true)}>
                          Show all {items.length} {STATUS_LABEL[status].toLowerCase()} files
                        </button>
                      ) : null}
                    </div>
                  ))}
                </div>
              )}

              {phase !== 'done' ? (
                <>
                  <label className="git-push-button__label" htmlFor="git-push-message">Commit message</label>
                  <input
                    id="git-push-message"
                    type="text"
                    className="git-push-button__input"
                    value={message}
                    onChange={(event) => setMessage(event.target.value)}
                    disabled={busy}
                    data-testid="git-push-message"
                  />
                  <button
                    type="button"
                    className="git-push-button__primary"
                    onClick={() => void push()}
                    disabled={busy || plan.files.length === 0 || !message.trim()}
                    data-testid="git-push-confirm"
                  >
                    {phase === 'pushing' ? 'Pushing…' : phase === 'reading' ? 'Reading…' : 'Push & open PR'}
                  </button>
                  {phase === 'failed' ? (
                    <button type="button" className="git-push-button__secondary" onClick={() => void fetchPlan()} data-testid="git-push-retry">
                      Re-check plan
                    </button>
                  ) : null}
                </>
              ) : null}
            </>
          ) : null}

          {phase === 'done' && verification ? (
            <div className="git-push-button__success" role="status" data-testid="git-push-success">
              <strong>Verified.</strong> Remote branch <code>{plan?.prBranch}</code> matches the pushed commit{' '}
              <code>{verification.remoteSha.slice(0, 7)}</code>
              {verification.prUrl ? (
                <>
                  {' '}<a href={verification.prUrl} target="_blank" rel="noreferrer">Open pull request{verification.prNumber ? ` #${verification.prNumber}` : ''}</a>
                </>
              ) : null}
              <button type="button" className="git-push-button__primary" onClick={close} data-testid="git-push-done">Done</button>
            </div>
          ) : null}

          {error ? (
            <div className="git-push-button__error" role="alert" data-testid="git-push-error">
              <strong>{error.stage ? `${error.stage.charAt(0).toUpperCase()}${error.stage.slice(1)} failed. ` : ''}</strong>
              {error.message}
              {error.pushedSha ? <div>Pushed locally: <code>{error.pushedSha.slice(0, 7)}</code></div> : null}
              {error.remoteSha ? <div>Remote observed: <code>{error.remoteSha.slice(0, 7)}</code></div> : null}
              {error.prUrl ? <div><a href={error.prUrl} target="_blank" rel="noreferrer">Open pull request</a></div> : null}
              {error.recovery ? <div className="git-push-button__recovery">{error.recovery}</div> : null}
              <div>
                <a href={repoUrl} target="_blank" rel="noreferrer">Open repo on GitHub</a>
              </div>
            </div>
          ) : null}
        </div>
      )}
    </div>
  );
}
