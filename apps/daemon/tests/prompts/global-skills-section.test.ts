import { describe, expect, it } from 'vitest';

import { composeSystemPrompt } from '../../src/prompts/system.js';

describe('daemon composeSystemPrompt — global skills section', () => {
  it('renders a ## Global skills section when globalSkillBody is provided', () => {
    const prompt = composeSystemPrompt({
      globalSkillBody: '# Global\n\nAlways do X.',
    });
    expect(prompt).toContain('## Global skills');
    expect(prompt).toContain('Always do X.');
  });

  it('renders the global section AHEAD of the active project skill', () => {
    const prompt = composeSystemPrompt({
      globalSkillBody: '# Global\n\nGlobal always.',
      skillBody: '# Project\n\nProject-specific.',
      skillName: 'Project skill',
    });
    const globalIdx = prompt.indexOf('## Global skills');
    const activeIdx = prompt.indexOf('## Active skill');
    expect(globalIdx).toBeGreaterThanOrEqual(0);
    expect(activeIdx).toBeGreaterThanOrEqual(0);
    expect(globalIdx).toBeLessThan(activeIdx);
  });

  it('renders nothing when globalSkillBody is empty', () => {
    const prompt = composeSystemPrompt({
      globalSkillBody: '',
      skillBody: '# Project\n\nProject-specific.',
      skillName: 'Project skill',
    });
    expect(prompt).not.toContain('## Global skills');
  });

  it('renders nothing when globalSkillBody is absent', () => {
    const prompt = composeSystemPrompt({
      skillBody: '# Project\n\nProject-specific.',
    });
    expect(prompt).not.toContain('## Global skills');
  });

  it('multi-block body is preserved verbatim (global first, --- separator)', () => {
    const body = '## Global skill — Alpha\n\nAlpha body.\n\n---\n\n## Global skill — Beta\n\nBeta body.';
    const prompt = composeSystemPrompt({
      globalSkillBody: body,
      skillBody: '# Project\n\nProject-specific.',
    });
    expect(prompt).toContain('Global skill — Alpha');
    expect(prompt).toContain('Global skill — Beta');
    expect(prompt).toContain('---');
    const alphaIdx = prompt.indexOf('Global skill — Alpha');
    const betaIdx = prompt.indexOf('Global skill — Beta');
    expect(alphaIdx).toBeLessThan(betaIdx);
  });
});
