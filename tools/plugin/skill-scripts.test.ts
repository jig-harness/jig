/**
 * The do-item and followup skills keep their texts in the plugin and their
 * scripts in the standalone harness: the plugin the release channels ship
 * holds no script of theirs, no text in it or in the repository's documents
 * names one by a plugin path, and every script a text starts through the
 * harness is one the harness has.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DO_ITEM } from "../../packages/harness/src/skills/do-item/lib/table.ts";
import { FOLLOWUP } from "../../packages/harness/src/skills/followup/lib/table.ts";
import { writeWorkingArtifact } from "./artifact.ts";

const root = resolve(import.meta.dirname, "../..");
const SCRIPTS = { "do-item": DO_ITEM, followup: FOLLOWUP } as const;
const SKILLS = Object.keys(SCRIPTS) as (keyof typeof SCRIPTS)[];

let scratch: string;
let shipped: string[];
beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "jig-skill-scripts-"));
  writeWorkingArtifact(root, scratch);
  shipped = readdirSync(scratch, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Every document of the plugin as shipped and of the repository beside it, by path. */
function texts(): { path: string; text: string }[] {
  const documents = [
    ...shipped.filter((path) => path.endsWith(".md")),
    ...["modules", "docs", ".config/followup"].flatMap((folder) =>
      readdirSync(join(root, folder), { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
        .map((entry) => join(entry.parentPath, entry.name)),
    ),
    join(root, "CONTRIBUTING.md"),
  ];
  return documents.map((path) => ({ path, text: readFileSync(path, "utf8") }));
}

test("the shipped do-item and followup directories hold documents only", () => {
  for (const skill of SKILLS) {
    const own = shipped.filter((path) =>
      path.startsWith(join(scratch, "plugin/skills", skill, "/")),
    );
    expect(own.length).toBeGreaterThan(1);
    expect(own.filter((path) => !path.endsWith(".md"))).toEqual([]);
  }
});

test("no text names a do-item or followup script by a path inside the plugin", () => {
  const named = texts().flatMap(({ path, text }) =>
    [...text.matchAll(/\b(?:do-item|followup)\/scripts\/\S*/g)].map(
      ([match]) => `${path}: ${match}`,
    ),
  );
  expect(named).toEqual([]);
  // In a skill's own text a path may leave the skill's name out. A name with
  // neither the directory nor lib/ in front is an example of a consumer's own.
  for (const skill of SKILLS) {
    const own = texts().filter(({ path }) =>
      path.startsWith(join(scratch, "plugin/skills", skill, "/")),
    );
    const relative = own.flatMap(({ path, text }) =>
      [
        ...text.matchAll(
          /(?:\$\{CLAUDE_SKILL_DIR\}|<skill-dir>)\/scripts\/\S*|\bscripts\/lib\/\S*/g,
        ),
      ].map(([match]) => `${path}: ${match}`),
    );
    expect(relative).toEqual([]);
  }
});

test("every script a text starts through the harness is in that skill's table", () => {
  const started = texts().flatMap(({ path, text }) =>
    [
      ...text.matchAll(
        /standalone-harness\.ts" skill (?:--cwd "[^"]*" )?(do-item|followup) ([\w-]+)/g,
      ),
    ].map(([, skill, script]) => ({ path, skill, script })),
  );
  expect(new Set(started.map(({ skill }) => skill))).toEqual(new Set(SKILLS));
  for (const { path, skill, script } of started)
    expect(
      Object.keys(SCRIPTS[skill as keyof typeof SCRIPTS]),
      `${path} starts ${skill} ${script}`,
    ).toContain(script ?? "");
});
