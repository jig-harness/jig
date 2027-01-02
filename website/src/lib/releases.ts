/** The changelog's releases as the site shows them: rendered, newest first. */
import { changelog } from "./data/index.ts";
import type { ChangelogRelease } from "./data/whats-new.ts";
import { md, mdInline } from "./markdown.ts";

const FROM = "CHANGELOG.md";
/** The releases What's new shows whole; the rest are on its archive page. */
const LATEST = 10;

export interface ReleaseNotes {
  id: string;
  title: string;
  /** Product label when multiple products are listed (e.g. Plugin, jig, Hub). */
  product?: string;
  /** "13 Oct 2026"; empty for changes no release holds yet. */
  date: string;
  leadHtml: string;
  parts: { title: string; html: string }[];
}

export const dateLabel = (date: string): string =>
  date
    ? new Date(`${date}T12:00:00Z`).toLocaleDateString("en-GB", {
        day: "numeric",
        month: "short",
        year: "numeric",
        timeZone: "UTC",
      })
    : "";

const released = (): ChangelogRelease[] =>
  changelog().releases.filter((r) => !r.unreleased);
export const latestReleases = (): ChangelogRelease[] =>
  released().slice(0, LATEST);
export const earlierReleases = (): ChangelogRelease[] =>
  released().slice(LATEST);

export const releaseTag = (r: ChangelogRelease): string =>
  `${r.tagPrefix ?? "v"}${r.version}`;

export async function rendered(r: ChangelogRelease): Promise<ReleaseNotes> {
  const from = r.sourceFile ?? FROM;
  const tag = releaseTag(r);
  const unreleasedId =
    r.product && r.product !== "plugin"
      ? `unreleased-${r.product}`
      : "unreleased";
  return {
    id: r.unreleased ? unreleasedId : tag,
    title: r.unreleased ? "Not released yet" : tag,
    ...(r.productLabel ? { product: r.productLabel } : {}),
    date: dateLabel(r.date),
    leadHtml: r.lead ? await mdInline(r.lead, from) : "",
    parts: await Promise.all(
      r.parts.map(async (p) => ({
        title: p.title,
        html: await md(p.body, from),
      })),
    ),
  };
}

/** Releases by the month they came out in, "October 2026", newest first. */
export function byMonth(
  releases: readonly ChangelogRelease[],
): { month: string; id: string; releases: ChangelogRelease[] }[] {
  const months = Map.groupBy(releases, (r) => r.date.slice(0, 7));
  return [...months].map(([key, list]) => ({
    month: new Date(`${key}-01T12:00:00Z`).toLocaleDateString("en-GB", {
      month: "long",
      year: "numeric",
      timeZone: "UTC",
    }),
    id: `m-${key}`,
    releases: list,
  }));
}
