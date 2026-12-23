/**
 * Facts the whole site states, read from the repository at build time so
 * they cannot drift: the plugin's version and its release date.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The repository root, given by astro.config.ts. */
export const repoRoot: string = import.meta.env.JIG_REPO_ROOT;

/** A repository file's text, by its path from the repository root. */
export function read(path: string): string {
  return readFileSync(join(repoRoot, path), "utf8");
}

export interface Release {
  version: string;
  date: string;
}

/** The current plugin version and the date of its changelog heading. */
export function currentRelease(): Release {
  const manifest: unknown = JSON.parse(
    read("plugin/.claude-plugin/plugin.json"),
  );
  const version =
    typeof manifest === "object" && manifest !== null && "version" in manifest
      ? String(manifest.version)
      : "";
  const heading = new RegExp(
    `^## \\[${version.replace(/\./g, "\\.")}\\] - (\\d{4}-\\d{2}-\\d{2})`,
    "m",
  );
  return { version, date: heading.exec(read("CHANGELOG.md"))?.[1] ?? "" };
}

export interface NavLink {
  label: string;
  href: string;
}

/** A top-level entry; a section with pages of its own lists them, its
    landing page first. */
export interface NavEntry extends NavLink {
  pages?: readonly NavLink[];
}

/**
 * The site's menu: how Jig works, how to adopt it, then the reference behind
 * both. The home page is the logo. An entry joins the menu in the change that
 * brings its page, so no entry leads nowhere. The order once all pages exist:
 * How it works, Dashboard, Models and learning, Security, Adopt, Docs.
 */
export const NAV: readonly NavEntry[] = [
  {
    label: "How it works",
    href: "/factory/",
    /* FACTORY.md's order: the line a work item travels, what a hub adds to
       it, what comes before it, what it stands on, and the loop around it;
       then the list of what a team gets. */
    pages: [
      { label: "Overview", href: "/factory/" },
      { label: "Architecture", href: "/factory/architecture/" },
      { label: "The line", href: "/factory/line/" },
      { label: "With a hub", href: "/factory/unattended/" },
      { label: "Deciding what to build", href: "/factory/design/" },
      { label: "What it stands on", href: "/factory/scaffolding/" },
      { label: "The loop that sharpens it", href: "/factory/learning-loop/" },
      { label: "What you get", href: "/features/" },
    ],
  },
  {
    label: "Adopt",
    href: "/adopt/",
    pages: [
      { label: "Getting started", href: "/adopt/" },
      { label: "Existing repository", href: "/adopt/existing/" },
      { label: "New project", href: "/adopt/greenfield/" },
      { label: "The plugin", href: "/adopt/plugin/" },
      { label: "Configuration", href: "/adopt/configuration/" },
      { label: "Extending", href: "/adopt/extending/" },
      { label: "Mechanisms", href: "/adopt/mechanisms/" },
    ],
  },
  {
    label: "Docs",
    href: "/docs/",
    pages: [
      { label: "All reference", href: "/docs/" },
      { label: "Modules", href: "/modules/" },
      { label: "Skills", href: "/skills/" },
      { label: "Principles", href: "/principles/" },
      { label: "Glossary", href: "/glossary/" },
      { label: "Protocol", href: "/protocol/" },
      { label: "What's new", href: "/whats-new/" },
      { label: "Statistics", href: "/stats/" },
    ],
  },
];

/** Where a page stands in the menu: its entry, and the entry's page it is or
    lies below. */
export interface Place {
  entry: NavEntry;
  page?: NavLink;
}

/**
 * The place of a page's address in the menu, by the longest menu address it
 * begins with: `/modules/M2/` stands under Docs at Modules, and
 * `/factory/line/` at The line rather than at the overview above it.
 */
export function placeOf(
  path: string,
  nav: readonly NavEntry[] = NAV,
): Place | undefined {
  const at = path.replace(/\/?$/, "/");
  return nav
    .flatMap((entry): { href: string; place: Place }[] => [
      { href: entry.href, place: { entry } },
      ...(entry.pages ?? []).map((page) => ({
        href: page.href,
        place: { entry, page },
      })),
    ])
    .filter(({ href }) => at.startsWith(href))
    .reduce<{ href: string; place: Place } | undefined>(
      (best, next) =>
        best && best.href.length > next.href.length ? best : next,
      undefined,
    )?.place;
}
