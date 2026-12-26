/**
 * Facts the whole site states, read from the repository at build time so
 * they cannot drift: the plugin's version and its release date.
 */
import { existsSync, readFileSync } from "node:fs";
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

/** Whether the site has a page at an address, so nothing links to one that a
    change brings later. */
export function hasPage(href: string): boolean {
  const page = join(repoRoot, "website/src/pages", href);
  return (
    existsSync(`${page.replace(/\/$/, "")}.astro`) ||
    existsSync(join(page, "index.astro"))
  );
}

/**
 * The site's menu: how Jig works, its dashboard, its security, the models it
 * uses, how to adopt it, then the
 * reference behind them. The home page is the logo.
 */
export const NAV: readonly NavEntry[] = [
  {
    label: "How it works",
    href: "/factory/",
    pages: [
      { label: "Overview", href: "/factory/" },
      { label: "Why Jig", href: "/factory/why/" },
      { label: "The line", href: "/factory/line/" },
      { label: "With a hub", href: "/factory/unattended/" },
      { label: "Architecture", href: "/factory/architecture/" },
    ],
  },
  { label: "Dashboard", href: "/dashboard/" },
  { label: "Security", href: "/security/" },
  { label: "Models", href: "/models-and-learning/" },
  {
    label: "Adopt",
    href: "/adopt/",
    pages: [
      { label: "Install and audit", href: "/adopt/" },
      { label: "Existing repository", href: "/adopt/existing/" },
      { label: "New project", href: "/adopt/greenfield/" },
      { label: "Plugin guide", href: "/adopt/plugin/" },
      { label: "Configuration", href: "/adopt/configuration/" },
      { label: "Extending Jig", href: "/adopt/extending/" },
      { label: "Scripts and models", href: "/adopt/mechanisms/" },
    ],
  },
  {
    label: "Docs",
    href: "/docs/",
    pages: [
      { label: "All docs", href: "/docs/" },
      { label: "Modules", href: "/modules/" },
      { label: "Skills", href: "/skills/" },
      { label: "Principles", href: "/principles/" },
      { label: "Glossary", href: "/glossary/" },
      { label: "Protocol", href: "/protocol/" },
      { label: "What's new", href: "/whats-new/" },
      { label: "Code statistics", href: "/stats/" },
    ],
  },
];

/** The menu as a page shows it: the entries whose page the site has. */
export const shownMenu = (): NavEntry[] =>
  NAV.filter((n) => hasPage(n.href)).map((n) =>
    n.pages ? { ...n, pages: n.pages.filter((p) => hasPage(p.href)) } : n,
  );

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
