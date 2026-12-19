// The local skills' scripts import across move groups only through shared code.
//
// The harness split moves the skills' execution scripts out of the plugin one
// group of skills at a time, and the plugin's artifact is built without the
// harness. A script that imports a module under another group's `scripts/`
// ties the two groups together, and a plugin file (shared code, `jig gc`,
// `jig budget`) that imports any skill's `scripts/` breaks when that skill
// moves. This check fails on both, and on a skill directory with a `scripts/`
// that the group table below does not name, so a new skill picks its group
// before it lands.
//
// A module used by several groups lives under `plugin/shared/`; a module used
// by one group lives in that group's own `scripts/`. There is no allow list.
// The retiring group (`steward`, `capacity`, `operator`) neither imports nor is
// imported by the others, so deleting it later touches nothing else.
//
// Only the importing file's place decides: a skill's tests, outside its
// `scripts/`, move with the skill and are not judged. Imports come from the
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
  retiring: ["steward", "capacity", "operator"],
};

/** Directories outside `plugin/skills/` that form one group of their own. */
const DIRECTORY_GROUPS: ReadonlyArray<readonly [string, string]> = [
  ["plugin/gc/", "gc"],
  ["plugin/budget/", "gc"],
];

const SKILL_SCRIPTS = /^plugin\/skills\/([^/]+)\/scripts\//;

const GROUP_OF_SKILL = new Map(
  Object.entries(SKILL_GROUPS).flatMap(([group, skills]) =>
    skills.map((skill) => [skill, group] as const),
  ),
);

/** The skill whose `scripts/` holds `path`, or `null`. */
function skillScriptsOf(path: string): string | null {
  return SKILL_SCRIPTS.exec(path)?.[1] ?? null;
}

/**
 * The place a file's imports are judged from: `shared` for plugin shared code,
 * a group name for a skill's `scripts/`, `gc`/`budget` code, or `null` for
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

/** The findings for the edges that cross a group boundary. */
export function judgeEdges(edges: readonly Edge[]): Finding[] {
  const findings: Finding[] = [];
  const reported = new Set<string>();
  for (const edge of edges) {
    const target = skillScriptsOf(edge.to);
    if (target === null) continue;
    const from = placeOf(edge.from);
    if (from === null) continue;
    const to = placeOf(edge.to);
    if (from === to) continue;
    const key = `${edge.from} -> ${edge.to}`;
    if (reported.has(key)) continue;
    reported.add(key);
    const shared = from === "shared";
    const plugin = from === "gc";
    findings.push({
      rule: RULE,
      file: edge.from,
      line: edge.line,
      problem: shared
        ? `plugin shared code imports ${edge.to}, a script of the ${target} skill`
        : plugin
          ? `jig gc / jig budget code imports ${edge.to}, a script of the ${target} skill`
          : `a ${from} script imports ${edge.to}, a script of the ${to} group (${target} skill)`,
      remedy: shared
        ? "move what shared code needs out of the skill's scripts/ into plugin/shared/, and import it from there"
        : plugin
          ? "move what gc or budget needs into plugin/shared/ and import it from there"
          : "move the module into plugin/shared/ when several groups use it, or into the importing group's own scripts/ when only that group does",
    });
  }
  return findings;
}

/** A finding for each skill with a `scripts/` directory the group table does not name. */
export function unnamedSkills(paths: readonly string[]): Finding[] {
  const skills = new Set<string>();
  for (const path of paths) {
    const skill = skillScriptsOf(path);
    if (skill !== null) skills.add(skill);
  }
  return [...skills]
    .filter((skill) => !GROUP_OF_SKILL.has(skill))
    .sort()
    .map((skill) => ({
      rule: GROUP_RULE,
      file: `plugin/skills/${skill}/scripts`,
      problem: `the ${skill} skill has a scripts/ directory that no move group names`,
      remedy: "add the skill to SKILL_GROUPS in scripts/check-skill-groups.ts",
    }));
}

export function checkSkillGroups(root = "."): number {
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
    `${RULE}: OK — no skill script imports another move group's scripts, and plugin shared code, gc and budget import no skill's scripts`,
  );
  return 0;
}

if (import.meta.main) cli(() => checkSkillGroups(process.argv[2]));
