// The local skills' scripts import across move groups only through shared code.
//
// A move group is a set of skills that move together, one group per move; the
// groups are named in the table below. The plugin's shared code (`jig gc`,
// `jig budget` included) imports nothing from a skill's tree, and a skill's
// scripts import another group's files only through shared code. A skill's
// scripts are `plugin/skills/<skill>/scripts/`, or
// `packages/harness/src/skills/<skill>/` once the skill has moved into the
// standalone harness. A file that imports a module another group moves with
// ties the two groups together. This check fails on both, on a skill the table
// lists twice, and on a skill with scripts that the table does not name, so a
// new skill picks its group before it lands.
//
// A module used by several groups lives under `plugin/shared/`; a module used
// by one group lives in that group's own `scripts/`. A skill whose scripts
// moved into the standalone harness is judged the same at
// `packages/harness/src/skills/<skill>/`; the files beside those directories
// join every skill's scripts into one command and belong to no group. There is no allow list.
// The retiring group (`steward`, `capacity`) neither imports nor is
// imported by the others, so deleting it later touches nothing else.
//
// The check reads direct imports. It does not follow one through
// `plugin/dispatch`, nor see a script run by its path (`jig gc` runs drive-pr's
// `reap-state.ts` so): such a path is re-pointed with the skill that moves.
//
// Only the importing file's place decides: a skill's tests, outside its
// scripts, move with the skill and are not judged. Imports come from the
// shared import graph (`import-graph.ts`).
//
// Exit 1 on a finding, 2 when it cannot check.
import { cli } from "../lib/cli.ts";
import { repoFiles } from "../lib/files.ts";
import {
  couldNotCheck,
  type Finding,
  reportFindings,
} from "../lib/findings.ts";
import { type Edge, messageOf, repositoryGraph } from "./import-graph.ts";

const RULE = "skill-groups";
const GROUP_RULE = "skill-groups-table";

/** The move groups and the skills each holds, as the harness split moves them. */
export const SKILL_GROUPS: Readonly<Record<string, readonly string[]>> = {
  "drive-pr": ["drive-pr"],
  "do-item": ["do-item", "followup"],
  delivery: [
    "resolve-review-comments",
    "resolve-conflicts",
    "review",
    "fix-ci",
    "change-areas",
    "changelog",
    "reflect",
    "review-reflections",
  ],
  planning: [
    "audit",
    "priorities",
    "plan-epic",
    "file-issue",
    "work-batch",
    "accept-epic",
    "decide",
    "adr",
    "docs",
    "explain",
    "code-stats",
    "descar",
    "design-brief-builder",
    "red-team",
    "jig",
    "orchestrate",
  ],
  retiring: ["steward", "capacity"],
};

/** Directories outside `plugin/skills/` and the group each belongs to. */
const DIRECTORY_GROUPS: ReadonlyArray<readonly [string, string]> = [
  ["packages/harness/src/gc/", "gc"],
  ["packages/harness/src/budget/", "gc"],
  ["packages/harness/src/skills/do-item/", "do-item"],
  ["packages/harness/src/skills/followup/", "do-item"],
];

const SKILL_SCRIPTS =
  /^(plugin\/skills\/([^/]+)\/scripts|packages\/harness\/src\/skills\/([^/]+))\//;
const SKILL_FILE =
  /^(plugin\/skills\/([^/]+)|packages\/harness\/src\/skills\/([^/]+))\//;

const GROUP_OF_SKILL = new Map(
  Object.entries(SKILL_GROUPS).flatMap(([group, skills]) =>
    skills.map((skill) => [skill, group] as const),
  ),
);

/** Code-unit order, so findings sort the same on every host's locale. */
function byCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** A skill and the directory of its that a path is in. */
interface SkillPlace {
  skill: string;
  directory: string;
}

function placeIn(pattern: RegExp, path: string): SkillPlace | null {
  const [, directory, plugin, harness] = pattern.exec(path) ?? [];
  const skill = plugin ?? harness;
  return directory === undefined || skill === undefined
    ? null
    : { skill, directory };
}

/** The skill whose scripts hold `path`, or `null`. */
function skillScriptsOf(path: string): string | null {
  return placeIn(SKILL_SCRIPTS, path)?.skill ?? null;
}

/** The skill whose tree holds `path`, or `null`. */
function skillOf(path: string): string | null {
  return placeIn(SKILL_FILE, path)?.skill ?? null;
}

/** The move group of `skill`, or a group of its own when the table names none. */
function groupOfSkill(skill: string): string {
  return GROUP_OF_SKILL.get(skill) ?? `skill:${skill}`;
}

/**
 * The place a file's imports are judged from: `shared` for plugin shared code,
 * a group name for a skill's scripts, `gc`/`budget` code, or `null` for
 * every other file, which may import any skill's scripts.
 */
export function placeOf(path: string): string | null {
  if (path.startsWith("plugin/shared/")) return "shared";
  for (const [prefix, group] of DIRECTORY_GROUPS)
    if (path.startsWith(prefix)) return group;
  const skill = skillScriptsOf(path);
  return skill === null
    ? null
    : (GROUP_OF_SKILL.get(skill) ?? `skill:${skill}`);
}

/** What a finding says of an importer and how to clear it, by the importer's place. */
function advice(from: string): { importer: string; remedy: string } {
  if (from === "shared")
    return {
      importer: "plugin shared code",
      remedy:
        "move what shared code needs out of the skill's scripts into plugin/shared/, and import it from there",
    };
  if (from === "gc")
    return {
      importer: "jig gc / jig budget code",
      remedy:
        "move what gc or budget needs into plugin/shared/ and import it from there",
    };
  return {
    importer: `a ${from} script`,
    remedy:
      "move the module into plugin/shared/ when several groups use it, or into the importing group's own scripts when only that group does",
  };
}

/** The finding for an edge that crosses a group boundary, or `null`. */
function judgeEdge(edge: Edge): Finding | null {
  const skill = skillOf(edge.to);
  const from = placeOf(edge.from);
  if (skill === null || from === null) return null;
  const to = groupOfSkill(skill);
  if (from === to) return null;
  const { importer, remedy } = advice(from);
  const what =
    skillScriptsOf(edge.to) === null
      ? `a file of the ${skill} skill`
      : `a script of the ${skill} skill`;
  return {
    rule: RULE,
    file: edge.from,
    line: edge.line,
    problem: `${importer} imports ${edge.to}, ${what} (${to} group)`,
    remedy,
  };
}

/** The findings for the edges that cross a group boundary, one for each importer and target. */
export function judgeEdges(edges: readonly Edge[]): Finding[] {
  const findings = new Map<string, Finding>();
  for (const edge of edges) {
    const key = `${edge.from} -> ${edge.to}`;
    const finding = findings.has(key) ? null : judgeEdge(edge);
    if (finding !== null) findings.set(key, finding);
  }
  return [...findings.values()];
}

/** A finding for each scripts directory of a skill the group table does not name. */
export function unnamedSkills(paths: readonly string[]): Finding[] {
  const skills = new Map<string, string>();
  for (const path of paths) {
    const place = placeIn(SKILL_SCRIPTS, path);
    if (place !== null) skills.set(place.directory, place.skill);
  }
  return [...skills]
    .filter(([, skill]) => !GROUP_OF_SKILL.has(skill))
    .sort(([a], [b]) => byCodeUnit(a, b))
    .map(([directory, skill]) => ({
      rule: GROUP_RULE,
      file: directory,
      problem: `the ${skill} skill has scripts that no move group names`,
      remedy: "add the skill to SKILL_GROUPS in scripts/check-skill-groups.ts",
    }));
}

/** A finding for each skill the group table lists more than once. */
export function duplicateMembers(
  groups: Readonly<Record<string, readonly string[]>> = SKILL_GROUPS,
): Finding[] {
  const seen = new Map<string, string>();
  const findings: Finding[] = [];
  for (const [group, skills] of Object.entries(groups)) {
    for (const skill of skills) {
      const earlier = seen.get(skill);
      if (earlier === undefined) {
        seen.set(skill, group);
        continue;
      }
      findings.push({
        rule: GROUP_RULE,
        file: "scripts/check-skill-groups.ts",
        problem: `the ${skill} skill is in both the ${earlier} and ${group} groups`,
        remedy: "list each skill in one group only",
      });
    }
  }
  return findings;
}

export function checkSkillGroups(root = "."): number {
  const table = duplicateMembers();
  if (table.length > 0) {
    reportFindings(table);
    return 1;
  }
  let edges: Edge[];
  let paths: string[];
  try {
    paths = repoFiles(root);
    edges = repositoryGraph(root);
  } catch (error) {
    return couldNotCheck(RULE, messageOf(error));
  }
  const findings = [...unnamedSkills(paths), ...judgeEdges(edges)];
  if (findings.length > 0) {
    reportFindings(findings);
    return 1;
  }
  console.log(
    `${RULE}: OK — no skill script imports another move group's files, and plugin shared code, gc and budget import nothing from a skill`,
  );
  return 0;
}

if (import.meta.main) cli(() => checkSkillGroups(process.argv[2]));
