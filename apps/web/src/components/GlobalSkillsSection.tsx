import { useCallback, useEffect, useMemo, useState } from 'react';
import { useI18n, useT } from '../i18n';
import {
  localizeSkillDescription,
  localizeSkillName,
} from '../i18n/content';
import { Icon } from './Icon';
import type { SkillSummary, SkillDetail } from '@open-design/contracts';
import type { SkillImportInput, SkillImportError } from '../providers/registry';
import {
  deleteGlobalSkill,
  fetchGlobalSkill,
  fetchGlobalSkills,
  importGlobalSkill,
  updateGlobalSkill,
} from '../providers/registry';

// Always-on global skills — injected into every project's agent system
// prompt. Same visual shape as the project skills panel but deliberately
// simpler: no workspace scoping, no source/type/category filters, no file
// tree. Global skills are a local, daemon-owned catalog, so they never
// render in the project catalog.

interface Props {
  /** Fires after every successful mutation so the App shell can refresh
   * derived state / evict previews whose project embeds the affected skill. */
  onSkillsChanged?: (affectedSkillId?: string) => void;
  /** Fires after every successful mutation so the shell can refresh shared catalogs. */
  onSkillsRefresh?: () => Promise<void> | void;
}

interface DraftState {
  name: string;
  description: string;
  triggers: string;
  body: string;
}

const EMPTY_DRAFT: DraftState = {
  name: '',
  description: '',
  triggers: '',
  body: '',
};

function summaryToDraft(skill: SkillSummary, body: string): DraftState {
  return {
    name: skill.name,
    description: skill.description,
    triggers: Array.isArray(skill.triggers) ? skill.triggers.join(', ') : '',
    body,
  };
}

function parseTriggers(raw: string): string[] {
  return raw
    .split(/[,\n]/)
    .map((t) => t.trim())
    .filter(Boolean);
}

function skillMatchesSearch(skill: SkillSummary, q: string): boolean {
  if (!q) return true;
  const hay = `${skill.name}\n${skill.description ?? ''}\n${(skill.triggers ?? []).join(' ')}`;
  return hay.toLowerCase().includes(q);
}

export function GlobalSkillsSection({ onSkillsChanged, onSkillsRefresh }: Props) {
  const { locale, t } = useI18n();
  const [catalog, setCatalog] = useState<SkillSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [search, setSearch] = useState('');

  // One row expanded at a time. `null` = everything collapsed.
  const [expandedId, setExpandedId] = useState<string | null>(null);
  // Inline body fetches for the expanded row.
  const [bodyById, setBodyById] = useState<Record<string, string>>({});
  const [bodyLoadingId, setBodyLoadingId] = useState<string | null>(null);

  const [creating, setCreating] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draft, setDraft] = useState<DraftState>(EMPTY_DRAFT);
  const [draftError, setDraftError] = useState<string | null>(null);
  const [draftSaving, setDraftSaving] = useState(false);

  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setLoadError(null);
    const list = await fetchGlobalSkills();
    setCatalog(list);
    setLoading(false);
    return list;
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const ensureBody = useCallback(async (id: string) => {
    if (bodyById[id] !== undefined) return bodyById[id];
    setBodyLoadingId(id);
    try {
      const detail: SkillDetail | null = await fetchGlobalSkill(id);
      const body = detail?.body ?? '';
      setBodyById((cur) => ({ ...cur, [id]: body }));
      return body;
    } finally {
      setBodyLoadingId((cur) => (cur === id ? null : cur));
    }
  }, [bodyById]);

  const filteredSkills = useMemo(() => {
    const q = search.trim().toLowerCase();
    return catalog.filter((s) => skillMatchesSearch(s, q));
  }, [catalog, search]);

  const cancelDraft = useCallback(() => {
    setCreating(false);
    setEditingId(null);
    setDraft(EMPTY_DRAFT);
    setDraftError(null);
    setDraftSaving(false);
  }, []);

  const startCreate = useCallback(() => {
    setEditingId(null);
    setDraft(EMPTY_DRAFT);
    setDraftError(null);
    setCreating(true);
    setExpandedId(null);
  }, []);

  const startEdit = useCallback((skill: SkillSummary) => {
    setCreating(false);
    setEditingId(skill.id);
    setDraft(summaryToDraft(skill, bodyById[skill.id] ?? ''));
    setDraftError(null);
  }, [bodyById]);

  const toggleExpanded = useCallback((id: string) => {
    if (expandedId === id) {
      setExpandedId(null);
      cancelDraft();
      setConfirmDeleteId(null);
      return;
    }
    setExpandedId(id);
    void ensureBody(id);
    setEditingId(null);
    setConfirmDeleteId(null);
  }, [expandedId, cancelDraft, ensureBody]);

  const submitCreate = useCallback(async () => {
    const name = draft.name.trim();
    if (!name) {
      setDraftError(t('globalSkills.nameRequired'));
      return;
    }
    if (!draft.body.trim()) {
      setDraftError(t('globalSkills.bodyRequired'));
      return;
    }
    setDraftSaving(true);
    setDraftError(null);
    const input: SkillImportInput = {
      name,
      description: draft.description.trim(),
      triggers: parseTriggers(draft.triggers),
      body: draft.body,
    };
    const result = await importGlobalSkill(input);
    setDraftSaving(false);
    if ('error' in result) {
      const err: SkillImportError = result.error;
      setDraftError(err.message || t('globalSkills.newError'));
      return;
    }
    cancelDraft();
    await refresh();
    await onSkillsRefresh?.();
    // Global skill changed: evict all projects' previews (they all embed it).
    onSkillsChanged?.();
  }, [draft, cancelDraft, refresh, t, onSkillsChanged, onSkillsRefresh]);

  const submitEdit = useCallback(async () => {
    if (!editingId) return;
    if (!draft.body.trim()) {
      setDraftError(t('globalSkills.bodyRequired'));
      return;
    }
    setDraftSaving(true);
    setDraftError(null);
    const result = await updateGlobalSkill(editingId, {
      name: draft.name,
      description: draft.description.trim(),
      triggers: parseTriggers(draft.triggers),
      body: draft.body,
    });
    setDraftSaving(false);
    if ('error' in result) {
      const err: SkillImportError = result.error;
      setDraftError(err.message || t('globalSkills.updateError'));
      return;
    }
    setBodyById((cur) => {
      const next = { ...cur };
      delete next[editingId];
      return next;
    });
    cancelDraft();
    await refresh();
    await onSkillsRefresh?.();
    onSkillsChanged?.();
  }, [draft, editingId, cancelDraft, refresh, t, onSkillsChanged, onSkillsRefresh]);

  const commitDelete = useCallback(async (id: string) => {
    setConfirmDeleteId(null);
    const result = await deleteGlobalSkill(id);
    if ('error' in result) {
      const err: SkillImportError = result.error;
      setLoadError(err.message || t('globalSkills.deleteError'));
      return;
    }
    setBodyById((cur) => {
      const next = { ...cur };
      delete next[id];
      return next;
    });
    if (expandedId === id) setExpandedId(null);
    if (editingId === id) cancelDraft();
    await refresh();
    await onSkillsRefresh?.();
    onSkillsChanged?.();
  }, [cancelDraft, expandedId, editingId, onSkillsChanged, onSkillsRefresh, refresh, setBodyById, t]);

  const renderedName = useCallback((skill: SkillSummary) => {
    return localizeSkillName(locale, skill) || skill.id;
  }, [locale]);

  return (
    <section className="settings-section settings-skills global-skills" data-testid="global-skills-section">
      <div className="global-skills-head">
        <h2 className="global-skills-title">{t('globalSkills.title')}</h2>
        <p className="global-skills-hint">{t('globalSkills.hint')}</p>
      </div>
      <div className="library-toolbar skills-toolbar">
        <div className="skills-toolbar-top">
          <input
            type="search"
            className="library-search"
            placeholder={t('globalSkills.search')}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label={t('globalSkills.search')}
          />
          <button
            type="button"
            className="primary skills-add-btn"
            onClick={startCreate}
            data-testid="global-skills-new"
          >
            <Icon name="plus" size={14} />
            <span>{t('globalSkills.new')}</span>
          </button>
        </div>
      </div>

      {loadError ? (
        <div className="library-import-error" role="alert">
          {loadError}
        </div>
      ) : null}

      {creating ? (
        <SkillDraftForm
          heading={t('globalSkills.new')}
          draft={draft}
          setDraft={setDraft}
          error={draftError}
          saving={draftSaving}
          isEdit={false}
          onCancel={cancelDraft}
          onSubmit={() => void submitCreate()}
        />
      ) : null}

      {loading ? (
        <div className="empty-card">
          <strong>…</strong>
        </div>
      ) : filteredSkills.length === 0 ? (
        !creating ? (
          <div className="empty-card">
            <strong>{t('globalSkills.empty')}</strong>
          </div>
        ) : null
      ) : (
        <div className="skills-rows" data-testid="global-skills-list">
          {filteredSkills.map((skill) => {
            const isExpanded = expandedId === skill.id;
            const isEditing = editingId === skill.id;
            return (
              <div
                key={skill.id}
                className={`skills-row${isExpanded ? ' skills-row-expanded' : ''}${isEditing ? ' skills-row-editing' : ''}`}
                data-testid={`global-skill-row-${skill.id}`}
              >
                <div className="skills-row-head">
                  <button
                    type="button"
                    className="skills-row-summary-btn"
                    onClick={() => toggleExpanded(skill.id)}
                    aria-expanded={isExpanded}
                    aria-controls={`global-skill-body-${skill.id}`}
                    title={isExpanded ? 'Collapse' : 'Expand'}
                  >
                    <span className="skills-row-icon" aria-hidden>
                      <Icon name="grid" size={14} />
                    </span>
                    <span className="skills-row-summary">
                      <span className="skills-row-summary-line">
                        <span className="skills-row-summary-name">{renderedName(skill)}</span>
                        <span className="skills-row-summary-source" title={t('globalSkills.automaticallyIncluded')}>
                          {t('globalSkills.source')}
                        </span>
                      </span>
                      {skill.description ? (
                        <span className="skills-row-summary-desc">
                          {localizeSkillDescription(locale, skill)}
                        </span>
                      ) : null}
                    </span>
                  </button>
                  <div className="skills-row-actions">
                    <button
                      type="button"
                      className="btn ghost skills-row-action"
                      onClick={() => void ensureBody(skill.id).then(() => startEdit(skill))}
                      data-testid={`global-skill-edit-${skill.id}`}
                      aria-label={t('globalSkills.edit')}
                    >
                      <Icon name="pencil" size={14} />
                    </button>
                    {confirmDeleteId === skill.id ? (
                      <>
                        <button
                          type="button"
                          className="btn danger skills-row-action"
                          onClick={() => void commitDelete(skill.id)}
                          data-testid={`global-skill-delete-confirm-${skill.id}`}
                        >
                          {t('globalSkills.deleteConfirm')}
                        </button>
                        <button
                          type="button"
                          className="btn ghost skills-row-action"
                          onClick={() => setConfirmDeleteId(null)}
                          aria-label={t('globalSkills.cancel')}
                        >
                          <Icon name="close" size={14} />
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        className="btn ghost skills-row-action"
                        onClick={() => setConfirmDeleteId(skill.id)}
                        aria-label={t('globalSkills.delete')}
                        data-testid={`global-skill-delete-${skill.id}`}
                      >
                        <Icon name="trash" size={14} />
                      </button>
                    )}
                  </div>
                </div>

                {isExpanded ? (
                  <div className="skills-row-body" id={`global-skill-body-${skill.id}`}>
                    {isEditing ? (
                      <SkillDraftForm
                        heading={t('globalSkills.edit')}
                        draft={draft}
                        setDraft={setDraft}
                        error={draftError}
                        saving={draftSaving}
                        isEdit
                        onCancel={cancelDraft}
                        onSubmit={() => void submitEdit()}
                      />
                    ) : (
                      <>
                        {bodyLoadingId === skill.id ? (
                          <div className="skills-body-loading">…</div>
                        ) : (
                          <p className="skills-body">{bodyById[skill.id] ?? ''}</p>
                        )}
                      </>
                    )}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}

function SkillDraftForm({
  heading,
  draft,
  setDraft,
  error,
  saving,
  isEdit,
  onCancel,
  onSubmit,
}: {
  heading: string;
  draft: DraftState;
  setDraft: React.Dispatch<React.SetStateAction<DraftState>>;
  error: string | null;
  saving: boolean;
  isEdit: boolean;
  onCancel: () => void;
  onSubmit: () => void;
}) {
  const t = useT();
  return (
    <div className="skills-draft library-import-form" data-testid={isEdit ? 'global-skills-edit-form' : 'global-skills-create-form'}>
      <header className="skills-draft-head">
        <div>
          <h4>{heading}</h4>
        </div>
      </header>
      <div className="library-import-row">
        <label>
          <span>{t('settings.skillsName')}</span>
          <input
            type="text"
            value={draft.name}
            disabled={isEdit}
            onChange={(e) => setDraft((d) => ({ ...d, name: e.target.value }))}
            placeholder="my-skill"
          />
        </label>
        <label>
          <span>{t('settings.skillsTriggers')}</span>
          <input
            type="text"
            value={draft.triggers}
            onChange={(e) => setDraft((d) => ({ ...d, triggers: e.target.value }))}
            placeholder="search the web, summarize"
          />
        </label>
      </div>
      <label className="library-import-block">
        <span>{t('settings.skillsDescription')}</span>
        <textarea
          rows={2}
          value={draft.description}
          onChange={(e) => setDraft((d) => ({ ...d, description: e.target.value }))}
          placeholder="What does this skill do? When should the agent reach for it?"
        />
      </label>
      <label className="library-import-block">
        <span>{t('settings.skillsBody')}</span>
        <textarea
          rows={14}
          value={draft.body}
          onChange={(e) => setDraft((d) => ({ ...d, body: e.target.value }))}
          placeholder={'# My skill\n\n1. Explain the workflow.\n2. Describe the inputs and outputs.'}
        />
      </label>
      {error ? (
        <div className="library-import-error" role="alert">
          {error}
        </div>
      ) : null}
      <div className="library-import-actions">
        <button
          type="button"
          className="btn ghost"
          onClick={onCancel}
          disabled={saving}
        >
          {t('common.cancel')}
        </button>
        <button
          type="button"
          className="btn primary"
          onClick={onSubmit}
          disabled={saving}
          data-testid="global-skills-save"
        >
          {saving
            ? t('globalSkills.saving')
            : isEdit
              ? t('globalSkills.save')
              : t('globalSkills.create')}
        </button>
      </div>
    </div>
  );
}
