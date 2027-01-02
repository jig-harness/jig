/**
 * What's new and what's next: CHANGELOG.md's releases and ROADMAP.md's open
 * items, grouped as the roadmap groups them.
 */
import { slug } from "../glossary.ts";
import { paragraphs, sections } from "../source.ts";

export interface ChangelogRelease {
  version: string;
  /** `2026-10-13`; empty for Unreleased. */
  date: string;
  unreleased: boolean;
  lead: string;
  /** `### Added`, `### Changed`, … each with its Markdown. */
  parts: { title: string; body: string }[];
  /** Product identifier when merged from multiple product changelogs. */
  product?: string;
  /** Human label for the product (e.g. Plugin, jig, Hub). */
  productLabel?: string;
  /** Tag prefix for this product (e.g. `v`, `harness-v`, `hub-v`). */
  tagPrefix?: string;
  /** Source changelog path relative to the repository root. */
  sourceFile?: string;
}

export interface Changelog {
  intro: string[];
  releases: ChangelogRelease[];
}

export interface ProductChangelogSource {
  product: string;
  label: string;
  tagPrefix: string;
  file: string;
  markdown: string;
}

export function parseChangelog(markdown: string): Changelog {
  const parts = sections(markdown);
  return {
    intro: paragraphs((parts[0]?.body ?? "").replace(/^# .+\n/, "")),
    releases: parts.slice(1).map(({ title, body }) => {
      const m = /^\[(.+?)\](?:\s*-\s*(\S+))?/.exec(title);
      const version = m?.[1] ?? title;
      const [lead, ...parts] = sections(body, 3);
      return {
        version,
        date: m?.[2] ?? "",
        unreleased: version === "Unreleased",
        lead: lead?.body ?? "",
        parts,
      };
    }),
  };
}

/**
 * Parse and merge multiple product changelogs (plugin, harness, hub) into one
 * stream of releases ordered newest first by date, preserving each release's
 * product metadata and tag prefix.
 */
export function parseProductChangelogs(
  sources: readonly ProductChangelogSource[],
): Changelog {
  let intro: string[] = [];
  const unreleased: ChangelogRelease[] = [];
  const released: (ChangelogRelease & { order: number })[] = [];

  sources.forEach((source, order) => {
    const parsed = parseChangelog(source.markdown);
    if (order === 0) intro = parsed.intro;
    for (const rel of parsed.releases) {
      const tagged: ChangelogRelease = {
        ...rel,
        product: source.product,
        productLabel: source.label,
        tagPrefix: source.tagPrefix,
        sourceFile: source.file,
      };
      if (rel.unreleased) unreleased.push(tagged);
      else released.push({ ...tagged, order });
    }
  });

  released.sort((a, b) => {
    if (a.date !== b.date) return b.date.localeCompare(a.date);
    if (a.order !== b.order) return a.order - b.order;
    return Bun.semver.order(b.version, a.version);
  });

  return {
    intro,
    releases: [
      ...unreleased,
      ...released.map(({ order: _order, ...rel }) => rel),
    ],
  };
}

export interface RoadmapItem {
  /** The item's number, or empty for an unnumbered group's bullets. */
  n: string;
  title: string;
  body: string;
}

export interface RoadmapGroup {
  name: string;
  id: string;
  /** Text under the group heading before its first item. */
  intro: string;
  items: RoadmapItem[];
}

/** Whether a roadmap reference names a group ("Later") rather than an item number. */
export const isRoadmapGroup = (ref: string) => !/^\d+$/.test(ref);

/**
 * The anchor a roadmap reference has on /whats-new/: an item by number
 * (`rm-item-4`), or a group by name (`rm-next`). Undefined for a group the
 * roadmap does not have.
 */
export function roadmapAnchor(
  groups: RoadmapGroup[],
  ref: string,
): string | undefined {
  if (!isRoadmapGroup(ref)) return `rm-item-${ref}`;
  return groups.find((g) => g.name === ref)?.id;
}

export function parseRoadmap(markdown: string): {
  intro: string;
  groups: RoadmapGroup[];
} {
  const parts = sections(markdown);
  return {
    intro: (parts[0]?.body ?? "").replace(/^# .+\n/, "").trim(),
    groups: parts.slice(1).map(({ title, body }) => {
      const [intro, ...items] = sections(body, 3);
      return {
        name: title,
        id: `rm-${slug(title)}`,
        intro: intro?.body ?? "",
        items: items.map((it) => {
          const m = /^(\d+)\.\s+(.*)$/.exec(it.title);
          return {
            n: m?.[1] ?? "",
            title: m?.[2] ?? it.title,
            body: it.body,
          };
        }),
      };
    }),
  };
}
