/**
 * The site's data, read from the repository once per build. Each function
 * reads its files on first use and keeps the result.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { type GlossaryEntry, parseGlossary } from "../glossary.ts";
import { list, read, repoRoot } from "../site.ts";
import { REPO_URL } from "../routes.ts";
import { firstParagraph } from "../source.ts";
import { parseBrownfield, parseGreenfield } from "./adoption.ts";
import { reportOf, runCodeStats } from "./code-stats.ts";
import { type Criterion, parseCriteria } from "./criteria.ts";
import { type Actor, parseFactory } from "./factory.ts";
import { parseFeatures } from "./features.ts";
import {
  clip,
  type ModuleDoc,
  type ModuleMeta,
  parseModule,
  parseModuleIndex,
  plain,
} from "./modules.ts";
import {
  type Principle,
  parsePrinciple,
  parsePrincipleIndex,
} from "./principles.ts";
import { parseProfiles } from "./profiles.ts";
import { parseReadme } from "./readme.ts";
import { parseSkills, type Skill } from "./skills.ts";
import {
  parseProductChangelogs,
  parseRoadmap,
  roadmapAnchor,
  type RoadmapItem,
} from "./whats-new.ts";

export { isRoadmapGroup } from "./whats-new.ts";

function once<T>(load: () => T): () => T {
  let value: { v: T } | undefined;
  return () => {
    value ??= { v: load() };
    return value.v;
  };
}

export const glossary = once((): GlossaryEntry[] =>
  parseGlossary(read("GLOSSARY.md")),
);

export const modules = once((): ModuleMeta[] =>
  parseModuleIndex(read("modules/README.md")),
);

const moduleDocs = once(
  () =>
    new Map(
      modules().map((m) => [m.id, parseModule(read(`${m.dir}/README.md`))]),
    ),
);

export function moduleDoc(id: string): ModuleDoc {
  const doc = moduleDocs().get(id);
  if (!doc) throw new Error(`no module ${id}`);
  return doc;
}

/** The problem a module solves, as one plain line short enough for a popover. */
export function moduleSummary(id: string): string {
  return clip(plain(moduleDoc(id).problem), 220);
}

export function moduleMeta(id: string): ModuleMeta {
  const meta = modules().find((m) => m.id === id);
  if (!meta) throw new Error(`no module ${id}`);
  return meta;
}

const CRITERIA_DIR = "plugin/skills/audit/criteria";

const criteria = once(() => {
  const out = new Map<string, Criterion[]>();
  for (const f of list(CRITERIA_DIR)) {
    if (!/^M\d+-.*\.yaml$/.test(f)) continue;
    const parsed = parseCriteria(read(`${CRITERIA_DIR}/${f}`));
    out.set(parsed.module, parsed.criteria);
  }
  return out;
});

/** A module's criteria, and the file they come from. */
export function criteriaOf(id: string): { list: Criterion[]; source: string } {
  const file = list(CRITERIA_DIR).find((f) => f.startsWith(`${id}-`));
  return {
    list: criteria().get(id) ?? [],
    source: file ? `${CRITERIA_DIR}/${file}` : CRITERIA_DIR,
  };
}

export const profiles = once(() =>
  parseProfiles(
    read("plugin/skills/audit/profiles.yaml"),
    read("profiles/README.md"),
    [...criteria().keys()],
  ),
);

export const principles = once((): (Principle & { file: string })[] => {
  const index = parsePrincipleIndex(read("principles/README.md"));
  return list("principles")
    .filter((f) => /^\d\d-.*\.md$/.test(f))
    .map((f) => {
      const p = parsePrinciple(read(`principles/${f}`));
      return { ...p, oneLiner: index.get(p.n) ?? "", file: `principles/${f}` };
    });
});

export const skills = once(() => parseSkills(read("plugin/README.md")));

/** The skills of the checkout, which may have one that no version ships yet. */
const nextSkills = once(() =>
  parseSkills(readFileSync(join(repoRoot, "plugin/README.md"), "utf8")),
);

/**
 * A skill a document names. FACTORY.md and FEATURES.md follow main, so they
 * may name one the installable version does not have: it has no page here.
 */
function namedSkill(name: string): { skill: Skill; ships: boolean } {
  const own = skills().find((s) => s.name === name);
  const skill = own ?? nextSkills().find((s) => s.name === name);
  if (!skill) throw new Error(`no skill ${name}`);
  return { skill, ships: own !== undefined };
}

/** What a skill (or the agent) does, as one plain line short enough for a popover. */
export const skillSummary = (name: string): string =>
  clip(plain(namedSkill(name).skill.purpose), 220);

/** A skill's page, or its source on main while no installable version has it. */
export function skillHref(name: string): string {
  const { skill, ships } = namedSkill(name);
  return ships ? `/skills/${name}/` : `${REPO_URL}/blob/main/${skill.source}`;
}

/** A plugin entry as the actor that runs something: a skill, or the agent. */
export function skillActor(name: string): Actor {
  return { kind: namedSkill(name).skill.agent ? "agent" : "skill", name };
}

/** The problem a tool under tools/ solves, from its README's first paragraph. */
export function toolSummary(name: string): string {
  return clip(plain(firstParagraph(read(`tools/${name}/README.md`))), 220);
}

export const factory = once(() => parseFactory(read("FACTORY.md")));

export const features = once(() => parseFeatures(read("FEATURES.md")));

export const brownfield = once(() =>
  parseBrownfield(read("adoption/brownfield.md")),
);

export const greenfield = once(() =>
  parseGreenfield(read("adoption/greenfield.md")),
);

export const PRODUCT_CHANGELOGS = [
  {
    product: "plugin",
    label: "Plugin",
    tagPrefix: "v",
    file: "CHANGELOG.md",
  },
  {
    product: "harness",
    label: "jig",
    tagPrefix: "harness-v",
    file: "packages/harness/CHANGELOG.md",
  },
  {
    product: "hub",
    label: "Hub",
    tagPrefix: "hub-v",
    file: "packages/hub/CHANGELOG.md",
  },
] as const;

export const changelog = once(() =>
  parseProductChangelogs([
    { ...PRODUCT_CHANGELOGS[0], markdown: read("CHANGELOG.md") },
    {
      ...PRODUCT_CHANGELOGS[1],
      markdown: read("packages/harness/CHANGELOG.md"),
    },
    { ...PRODUCT_CHANGELOGS[2], markdown: read("packages/hub/CHANGELOG.md") },
  ]),
);

export const roadmap = once(() => parseRoadmap(read("ROADMAP.md")));

/**
 * A roadmap item by its number. "Later" names a list of entries, not one
 * item, so it has none: whoever cites it says which entry it means.
 */
export function roadmapItem(n: string): RoadmapItem | undefined {
  return roadmap()
    .groups.flatMap((g) => g.items)
    .find((i) => i.n === n);
}

/**
 * The link to a roadmap reference: an item by number, or a group by name
 * ("Next", "Later"). A group the roadmap does not have fails the build.
 */
export function roadmapHref(ref: string): string {
  const anchor = roadmapAnchor(roadmap().groups, ref);
  if (!anchor) throw new Error(`roadmap: no group "${ref}"`);
  return `/whats-new/#${anchor}`;
}

export const readme = once(() => parseReadme(read("README.md")));

/**
 * Jig's own code statistics, counted by the code-stats skill from the
 * commit being built. A failed run or an unknown report shape fails the
 * build (code-stats.ts).
 */
export const codeStats = once(() => reportOf(runCodeStats(repoRoot)));
