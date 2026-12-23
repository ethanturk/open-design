import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  deleteGlobalSkill,
  importGlobalSkill,
  listGlobalSkills,
  resolveGlobalSkillId,
  slugifySkillName,
  updateGlobalSkill,
} from '../src/global-skills.js';
import { SkillImportError, slugifySkillName as userSkillSlug } from '../src/skills.js';

function freshRoot(): string {
  return mkdtempSync(path.join(tmpdir(), 'od-global-skills-'));
}

describe('global-skills wrapper', () => {
  let root: string;

  beforeEach(() => {
    root = freshRoot();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it('imports a skill into the global root and lists it tagged source=global', async () => {
    const result = await importGlobalSkill(root, {
      name: 'Review Style',
      description: 'Always review for style',
      body: '# Review Style\n\nCheck everything.',
      triggers: ['review', 'audit'],
    });

    expect(result.slug).toBe('review-style');
    expect(result.id).toBe('Review Style'); // raw name drives the id


    const skills = await listGlobalSkills(root);
    expect(skills).toHaveLength(1);
    expect(skills[0]).toMatchObject({
      id: 'Review Style',
      name: 'Review Style',
      source: 'global',
    });
    expect(skills[0].body).toContain('# Review Style');
  });

  it('returns an empty catalog for a missing root (never throws)', async () => {
    const missing = path.join(root, 'does-not-exist');
    const skills = await listGlobalSkills(missing);
    expect(skills).toEqual([]);
  });

  it('updates an existing global skill body and re-tags source=global', async () => {
    await importGlobalSkill(root, {
      name: 'Editorial Voice',
      body: '# Voice\n\nBe concise.',
    });
    const result = await updateGlobalSkill(root, {
      name: 'Editorial Voice',
      description: 'Tightened voice',
      body: '# Voice\n\nBe tight and specific.',
      triggers: ['writing'],
    });
    expect(result.slug).toBe('editorial-voice');

    const skills = await listGlobalSkills(root);
    expect(skills).toHaveLength(1);
    expect(skills[0].source).toBe('global');
    expect(skills[0].body).toContain('Be tight and specific.');
    expect(skills[0].description).toBe('Tightened voice');
  });

  it('deletes a global skill and removes it from the catalog', async () => {
    await importGlobalSkill(root, {
      name: 'Disposable',
      body: '# Disposable\n\nGone soon.',
    });
    await deleteGlobalSkill(root, 'disposable');
    const skills = await listGlobalSkills(root);
    expect(skills).toHaveLength(0);
  });

  it('rejects an empty name (throws SkillImportError BAD_REQUEST)', async () => {
    await expect(importGlobalSkill(root, { name: '', body: '# Body' } as any)).rejects.toThrow(SkillImportError);
    await expect(importGlobalSkill(root, { name: 'No body' })).rejects.toThrow(SkillImportError);
  });

  it('update requires a body', async () => {
    await importGlobalSkill(root, { name: 'Keep', body: '# Keep\n\nBody.' });
    await expect(
      updateGlobalSkill(root, { name: 'Keep', body: '' }),
    ).rejects.toThrow(SkillImportError);
  });

  it('resolveGlobalSkillId keeps unknown ids unchanged', () => {
    expect(resolveGlobalSkillId('definitely-not-a-real-id')).toBe('definitely-not-a-real-id');
  });

  it('slugifySkillName matches the user-skill slug rules', () => {
    expect(slugifySkillName('Really Long, Weird Name!!')).toBe(userSkillSlug('Really Long, Weird Name!!'));
  });

  it('never shadows built-in ids — global root is separate from the user root', async () => {
    // Importing into a global root must not consult the user-skills root.
    const userRoot = freshRoot();
    try {
      const res = await importGlobalSkill(root, {
        name: 'Global Only',
        body: '# Global\n\nOnly here.',
      });
      const userSkills = await listGlobalSkills(userRoot);
      expect(userSkills).toHaveLength(0);
      expect(res.id).toBe('Global Only'); // raw name drives the id
    } finally {
      rmSync(userRoot, { recursive: true, force: true });
    }
  });

  it('stores the SKILL.md on disk under <root>/<slug>/SKILL.md', async () => {
    await importGlobalSkill(root, {
      name: 'On Disk',
      description: 'Disk check',
      body: '# On Disk\n\nFile check.',
    });
    const file = path.join(root, 'on-disk', 'SKILL.md');
    const text = readFileSync(file, 'utf8');
    expect(text).toContain('# On Disk');
  });
});
