/**
 * Prompt-cache and discovery-budget hygiene for shipped plugin skills:
 * - No SKILL.md contains literal `$ARGUMENTS`, which triggers mid-body
 *   substitution and invalidates the
 *   [prompt-cache prefix](../../GLOSSARY.md#prompt-cache-prefix) for every
 *   byte after it.
 * - Explicit-only heavy workflows declare
 *   `disable-model-invocation: true` so they do not consume the always-loaded
 *   discovery listing.
 * - Path-bound workflow skills declare `paths:` scoping.
 */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const SKILLS_DIR = resolve(import.meta.dir, "../skills");
const FRONTMATTER = /^---\r?\n([\s\S]*?\r?\n)?---(?:\r?\n|$)/;

const EXPLICIT_ONLY_SKILLS = [
  "accept-epic",
  "adr",
  "audit",
  "design-brief-builder",
  "orchestrate",
  "plan-epic",
  "priorities",
  "review-reflections",
] as const;

function frontmatterOf(skill: string): Record<string, unknown> {
  const raw = readFileSync(join(SKILLS_DIR, skill, "SKILL.md"), "utf8");
  const match = raw.match(FRONTMATTER);
  if (!match) throw new Error(`${skill}/SKILL.md has no frontmatter`);
  return Bun.YAML.parse(match[1] ?? "") as Record<string, unknown>;
}

test("no plugin SKILL.md contains literal $ARGUMENTS mid-file", () => {
  const offenders: string[] = [];
  for (const entry of readdirSync(SKILLS_DIR, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const raw = readFileSync(join(SKILLS_DIR, entry.name, "SKILL.md"), "utf8");
    if (raw.includes("$ARGUMENTS")) offenders.push(entry.name);
  }
  expect(offenders).toEqual([]);
});

test("explicit-only skills opt out of model discovery and github-actions declares path scoping", () => {
  for (const skill of EXPLICIT_ONLY_SKILLS) {
    expect(frontmatterOf(skill)["disable-model-invocation"]).toBe(true);
    expect(frontmatterOf(skill)["user-invocable"]).not.toBe(false);
  }
  expect(frontmatterOf("github-actions").paths).toEqual([
    ".github/workflows/**",
    ".github/actions/**",
  ]);
});
