/**
 * The tree beside every reference page: the documentation in the groups a
 * reader looks for it in, and under the entry the reader is in, the pages
 * that belong to it (every module, every skill).
 */
import { modules, principles, skills } from "./data/index.ts";
import { protocolChapters } from "./protocol-source.ts";
import type { NavLink } from "./site.ts";

interface DocsGroup {
  title: string;
  links: readonly NavLink[];
}

/** A group of the tree, its pages written as address and label. */
const group = (title: string, pages: Record<string, string>): DocsGroup => ({
  title,
  links: Object.entries(pages).map(([href, label]) => ({ label, href })),
});

export const DOCS_GROUPS: readonly DocsGroup[] = [
  group("Get started", {
    "/adopt/": "Install and audit",
    "/adopt/existing/": "Existing repository",
    "/adopt/greenfield/": "New project",
  }),
  group("Run and configure", {
    "/adopt/plugin/": "Plugin guide",
    "/adopt/configuration/": "Configuration",
    "/adopt/extending/": "Extending Jig",
    "/adopt/mechanisms/": "Scripts and models",
  }),
  group("Reference", {
    "/features/": "What Jig includes",
    "/modules/": "Modules",
    "/skills/": "Skills",
    "/principles/": "Principles",
    "/protocol/": "Protocol",
    "/glossary/": "Glossary",
  }),
  group("How it works", {
    "/docs/how-it-works/": "The rules in full",
    "/docs/evidence/": "Tests and proofs",
  }),
  group("Updates", {
    "/whats-new/": "What's new",
    "/whats-new/earlier/": "Earlier releases",
    "/stats/": "Code statistics",
  }),
];

/** The pages below an entry of the tree, by its address. */
const FAMILIES: Readonly<Record<string, () => NavLink[]>> = {
  "/modules/": () =>
    modules().map((m) => ({
      label: `${m.id} ${m.title}`,
      href: `/modules/${m.id}/`,
    })),
  "/skills/": () =>
    skills().map((s) => ({ label: s.name, href: `/skills/${s.name}/` })),
  "/principles/": () =>
    principles().map((p) => ({
      label: p.title,
      href: `/principles/${p.n}/`,
    })),
  "/protocol/": () =>
    protocolChapters().map((c) => ({
      label: c.title,
      href: `/protocol/${c.chapter}/`,
    })),
};

export interface DocsPlace {
  /** The group's title. */
  group: string;
  /** The tree's entry the page is, or lies below. */
  entry: NavLink;
  /** The pages below that entry, when it has any. */
  family: NavLink[];
  /** The member of the family the page is, or lies below. */
  member?: NavLink;
}

/** Where an address stands in the tree, by the longest entry it begins with. */
export function docsPlace(path: string): DocsPlace | undefined {
  const at = path.replace(/\/?$/, "/");
  const found = DOCS_GROUPS.flatMap((g) =>
    g.links.map((entry) => ({ group: g.title, entry })),
  )
    // Install and audit is the whole of /adopt/, not of what lies below it.
    .filter(({ entry }) =>
      entry.href === "/adopt/" ? at === entry.href : at.startsWith(entry.href),
    )
    .sort((a, b) => b.entry.href.length - a.entry.href.length)[0];
  if (!found) return undefined;
  const family = FAMILIES[found.entry.href]?.() ?? [];
  return {
    ...found,
    family,
    member: family.find((m) => at.startsWith(m.href)),
  };
}
