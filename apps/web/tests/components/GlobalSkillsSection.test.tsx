// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GlobalSkillsSection } from '../../src/components/GlobalSkillsSection';
import { I18nProvider } from '../../src/i18n';
import type { SkillSummary } from '@open-design/contracts';

const originalFetch = globalThis.fetch;

function makeSkill(overrides: Partial<SkillSummary>): SkillSummary {
  return {
    id: 'skill',
    name: 'Skill',
    description: 'A skill',
    triggers: [],
    mode: 'prototype',
    previewType: 'html',
    designSystemRequired: true,
    defaultFor: [],
    upstream: null,
    hasBody: true,
    examplePrompt: '',
    aggregatesExamples: false,
    source: 'global',
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function renderSection(
  skills: SkillSummary[],
  onSkillsChanged?: (id?: string) => void,
) {
  let catalog = [...skills];
  let created = false;
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input.toString();
    if (url === '/api/global-skills' && (!init || init.method === undefined)) {
      return jsonResponse({ skills: catalog });
    }
    if (url === '/api/global-skills' && init?.method === 'POST') {
      const payload = init.body
        ? (JSON.parse(init.body as string) as { name?: string; description?: string; body?: string; triggers?: string[] })
        : {};
      const skill = makeSkill({
        id: 'created-skill',
        name: payload.name ?? 'Created',
        description: payload.description ?? '',
        triggers: payload.triggers ?? [],
        source: 'global',
      });
      catalog = [skill, ...catalog];
      created = true;
      return jsonResponse({ skill }, 201);
    }
    if (/^\/api\/global-skills\/[^/]+$/.test(url) && init?.method === 'PUT') {
      const payload = init.body
        ? (JSON.parse(init.body as string) as { name?: string; description?: string; body?: string; triggers?: string[] })
        : {};
      const id = decodeURIComponent(url.split('/').pop() ?? '');
      const idx = catalog.findIndex((s) => s.id === id);
      if (idx >= 0) {
        catalog = catalog.map((s) => (s.id === id ? makeSkill({ ...s, name: payload.name ?? s.name, description: payload.description ?? s.description, triggers: payload.triggers ?? s.triggers }) : s));
      }
      return jsonResponse({ skill: catalog.find((s) => s.id === id) ?? makeSkill({}) });
    }
    if (/^\/api\/global-skills\/[^/]+$/.test(url) && init?.method === 'DELETE') {
      const id = decodeURIComponent(url.split('/').pop() ?? '');
      catalog = catalog.filter((s) => s.id !== id);
      return jsonResponse({ ok: true });
    }
    if (/^\/api\/global-skills\/[^/]+$/.test(url) && !init?.method) {
      const id = decodeURIComponent(url.split('/').pop() ?? '');
      const skill = catalog.find((s) => s.id === id);
      if (!skill) return jsonResponse({ error: 'not found' }, 404);
      return jsonResponse({ ...skill, body: '# Body\n\nbody' });
    }
    return jsonResponse({ error: 'unexpected' }, 500);
  }) as unknown as typeof globalThis.fetch;

  const utils = render(
    <I18nProvider initial="en">
      <GlobalSkillsSection onSkillsChanged={onSkillsChanged} />
    </I18nProvider>,
  );
  return { ...utils, catalog: () => catalog, wasCreated: () => created };
}

describe('GlobalSkillsSection', () => {
  beforeEach(() => {
    globalThis.fetch = originalFetch;
  });

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });

  it('shows the empty-state hint when there are no global skills', async () => {
    renderSection([]);
    expect(await screen.findByText(/No global skills yet/i)).toBeTruthy();
  });

  it('lists the global skills tagged as global', async () => {
    renderSection([
      makeSkill({ id: 'Alpha', name: 'Alpha', description: 'First' }),
      makeSkill({ id: 'Beta', name: 'Beta', description: 'Second' }),
    ]);
    expect(await screen.findByText('Alpha')).toBeTruthy();
    expect(await screen.findByText('Beta')).toBeTruthy();
  });

  it('creates a global skill through the inline form and refreshes the list', async () => {
    const onSkillsChanged = vi.fn();
    const { wasCreated } = renderSection([], onSkillsChanged);

    const newBtn = await screen.findByTestId('global-skills-new');
    fireEvent.click(newBtn);

    await waitFor(() => {
      expect(screen.getByTestId('global-skills-create-form')).toBeTruthy();
    });

    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Created One' } });
    fireEvent.change(screen.getByLabelText('SKILL.md body'), {
      target: { value: '# Created\n\nBody text.' },
    });

    fireEvent.click(screen.getByTestId('global-skills-save'));

    await waitFor(() => {
      expect(wasCreated()).toBe(true);
    });
    // onSkillsChanged fired with no id, so every project's previews evict.
    await waitFor(() => {
      expect(onSkillsChanged).toHaveBeenCalledTimes(1);
    });
  });

  it('deletes a global skill after the confirm step', async () => {
    const catalogSkill = makeSkill({ id: 'Doomed', name: 'Doomed', description: '' });
    renderSection([catalogSkill]);

    const deleteBtn = await screen.findByTestId('global-skill-delete-Doomed');
    fireEvent.click(deleteBtn);

    const confirmBtn = await screen.findByTestId('global-skill-delete-confirm-Doomed');
    fireEvent.click(confirmBtn);

    await waitFor(() => {
      expect(screen.queryByTestId('global-skill-row-Doomed')).toBeNull();
    });
  });
});
