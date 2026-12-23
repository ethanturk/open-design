// Global skills — skills that are injected into every project's agent
// system prompt, regardless of which skill the project binds.
//
// They live under `<runtimeData>/global-skills/<slug>/SKILL.md` as their
// own filesystem root, owned by the daemon itself (like user-skills), so
// import/update/delete use the same primitives as the user-skills root but
// always tag `source: 'global'`. Global skills are never listed in the
// project-skill catalog (`GET /api/skills`) and never shadow built-ins:
// they are additional always-on instructions, not project-bound entries.
//
// Callers inject their bodies into the composed prompt with a dedicated
// "## Global skills" section ahead of the active project skill.

import {
  deleteUserSkill,
  importUserSkill,
  listSkills,
  resolveSkillId,
  slugifySkillName,
  SkillImportError,
  updateUserSkill,
  type SkillInfo,
  type SkillImportInput,
  type SkillImportResult,
  type SkillUpdateInput,
} from "./skills.js";

/** Import shape is identical to user skills; it always addresses the global root. */
export type GlobalSkillImportInput = SkillImportInput;

/**
 * `sourceDir` is never honoured here — global skills are never shadowed by
 * a built-in, so there is no built-in tree to clone. The extra field is kept
 * in the type so existing callers typed against SkillUpdateInput still
 * compile, but `updateGlobalSkill` always drops it before delegating.
 */
export type GlobalSkillUpdateInput = Omit<SkillUpdateInput, "sourceDir">;

export { SkillImportError, slugifySkillName };

/**
 * List the global root the same way `listSkills` lists the user-skills
 * root, retag every entry `source: 'global'`, and never workspace-scope
 * them — global skills are always visible to every caller. Empty/unreadable
 * roots yield an empty list (the same discovery contract as `listSkills`).
 */
export async function listGlobalSkills(globalSkillsRoot: string): Promise<SkillInfo[]> {
  const skills = await listSkills(globalSkillsRoot);
  return skills.map((skill) => ({ ...skill, source: "global" as const }));
}

export async function importGlobalSkill(
  globalSkillsRoot: string,
  input: GlobalSkillImportInput,
): Promise<SkillImportResult> {
  return importUserSkill(globalSkillsRoot, input);
}

export async function updateGlobalSkill(
  globalSkillsRoot: string,
  input: GlobalSkillUpdateInput,
): Promise<SkillImportResult> {
  // The user-skill `updateUserSkill` honours `sourceDir` to clone a built-in
  // side tree on first shadow-creation. Global skills have no built-in tree
  // to clone, so we drop that field before delegating.
  const { sourceDir: _ignoredSourceDir, ...rest } = input as SkillUpdateInput;
  return updateUserSkill(globalSkillsRoot, rest);
}

export async function deleteGlobalSkill(globalSkillsRoot: string, id: string): Promise<void> {
  return deleteUserSkill(globalSkillsRoot, id);
}

/** Resolve a stored/external id through the same deprecated-id alias map the rest of the app uses. */
export function resolveGlobalSkillId(id: string): string {
  const resolved = resolveSkillId(id);
  return typeof resolved === "string" && resolved.length > 0 ? resolved : id;
}
