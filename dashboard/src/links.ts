/**
 * Where the page links a pull request or an item that its record holds no
 * link for, worked out from the links the line does hold: a pull request
 * from its repository's forge address, an item from another item link of
 * the same repository's tracker (`shared/item-links.ts`). A record written
 * before the dispatcher kept links reads the same way.
 */
import type {
  LineLinks,
  LineSnapshot,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import {
  type ItemBases,
  itemBases,
  itemLinkFrom,
} from "../../plugin/shared/item-links.ts";
import { safeHref } from "./host-stamp.tsx";
import { itemWords, type Tracker } from "./tracker-name.ts";

/** What the line's links tell of each repository, and the title each target was read with. */
export interface Forges {
  /** The forge address a pull request's link starts with, per repository. */
  pulls: Map<string, string>;
  /** The tracker bases an item's link starts with, per repository. */
  items: Map<string, ItemBases>;
  /** Each target's title as the line holds it, by `<repo> <target>`. */
  titles: Map<string, string>;
  /** The tracker each repository's configuration names, as the line holds it. */
  trackers: Map<string, Tracker>;
  /** The work each target is linked to as the line holds it, by `<repo> <target>`. */
  links: Map<string, LineLinks>;
}

const PULL_URL = /^(https?:\/\/.*\/)([^/]+\/[^/]+)\/pull\/\d+$/i;

interface Linked {
  repo: string;
  target: string;
  url: string | null;
  title: string | null;
  links?: LineLinks | undefined;
}

function nestedLinksOf(entries: readonly Linked[]): Linked[] {
  const extra: Linked[] = [];
  for (const entry of entries) {
    if (entry.links === undefined) continue;
    for (const item of entry.links.items) {
      extra.push({
        repo: entry.repo,
        target: item.key,
        url: item.url,
        title: null,
      });
    }
    for (const pr of entry.links.prs) {
      extra.push({
        repo: entry.repo,
        target: `PR #${pr.number}`,
        url: pr.url,
        title: null,
      });
    }
  }
  return extra;
}

/** Every target the line names, with its repository, link and title. */
function linkedOf(line: LineSnapshot): Linked[] {
  const primary: Linked[] = [
    ...line.sessions,
    ...line.needs,
    ...line.queue,
    ...(line.ready ?? []).map((r) => ({ ...r, target: `PR #${r.pr}` })),
  ];
  const carried: Linked[] = (line.carried ?? []).flatMap((c) => [
    { repo: c.repo, target: c.target, url: null, title: null },
    { repo: c.repo, target: `PR #${c.pr}`, url: c.url, title: null },
  ]);
  const settled: Linked[] = (line.settled ?? []).flatMap((s) =>
    s.targets.map((target) => ({
      repo: s.repo,
      target,
      url: s.url,
      title: s.title,
    })),
  );
  const holds: Linked[] = (line.ready ?? []).flatMap((r) =>
    (r.mergeEvidence?.dependencyHoldsReleased ?? []).map((h) => ({
      repo: h.repo,
      target: h.item,
      url: h.url,
      title: h.title,
    })),
  );
  return [
    ...primary,
    ...nestedLinksOf(primary),
    ...carried,
    ...settled,
    ...holds,
  ];
}

/**
 * Where each repository's pull requests and items live, from the links the
 * line holds. A repository no pull-request link names takes the one forge the
 * line shows, when it shows exactly one.
 */
export function forgesOf(line: LineSnapshot | null): Forges {
  const forges: Forges = {
    pulls: new Map(),
    items: new Map(),
    titles: new Map(),
    trackers: new Map(),
    links: new Map(),
  };
  if (line === null) return forges;
  for (const r of line.repos)
    if (r.slug !== null) forges.trackers.set(r.slug, r.tracker);
  const linked = linkedOf(line);
  noteForges(forges, linked);
  for (const repo of new Set(linked.map((x) => x.repo)))
    forges.items.set(repo, itemBases(linked.filter((x) => x.repo === repo)));
  return forges;
}

const forgesByLine = new WeakMap<LineSnapshot, Forges>();

/** Reuse the link map for all records from one scoped line. */
export function forgesFor(line: LineSnapshot | null): Forges | null {
  if (line === null) return null;
  const known = forgesByLine.get(line);
  if (known !== undefined) return known;
  const forges = forgesOf(line);
  forgesByLine.set(line, forges);
  return forges;
}

/** The pull-request bases, titles and links the targets carry; the first of a target wins. */
function noteForges(forges: Forges, linked: Linked[]): void {
  for (const { url } of linked) {
    const safe = safeHref(url);
    const found = safe === null ? null : PULL_URL.exec(safe);
    if (found?.[1] !== undefined && found[2] !== undefined)
      forges.pulls.set(found[2], found[1]);
  }
  for (const x of linked) {
    const key = `${x.repo} ${x.target}`;
    if (x.title !== null && !forges.titles.has(key))
      forges.titles.set(key, x.title);
    if (x.links !== undefined && !forges.links.has(key))
      forges.links.set(key, x.links);
  }
}

function pullLink(repo: string, pr: string, forges: Forges): string | null {
  const known = forges.pulls.get(repo);
  if (known !== undefined) return safeHref(`${known}${repo}/pull/${pr}`);
  const bases = new Set(forges.pulls.values());
  const [only] = bases;
  return bases.size === 1 && only !== undefined
    ? safeHref(`${only}${repo}/pull/${pr}`)
    : null;
}

/** A target's link from the line's other links: a pull request's from its forge, an item's from its tracker; `null` when none tells. */
export function derivedLink(
  repo: string,
  target: string,
  forges: Forges,
): string | null {
  const pr = /^PR #(\d+)$/.exec(target)?.[1];
  if (pr !== undefined) return pullLink(repo, pr, forges);
  const bases = forges.items.get(repo);
  return bases === undefined ? null : safeHref(itemLinkFrom(bases, target));
}

/**
 * Resolves a real safe forge or tracker link for `target`, preferring an
 * explicit safe URL and falling back to derived forge/tracker bases.
 * Returns `null` when no safe link is available so callers render a plain identifier.
 */
export function resolveWorkLink(
  repo: string,
  target: string,
  explicitUrl: string | null | undefined,
  forges: Forges | null,
): string | null {
  const direct = safeHref(explicitUrl);
  if (direct !== null) return direct;
  if (forges === null) return null;
  return derivedLink(repo, target, forges);
}

/** Resolves a real safe pull-request link for `pr` in `repo`, or `null` when unavailable. */
export function resolvePrLink(
  repo: string,
  pr: number | string,
  explicitUrl: string | null | undefined,
  forges: Forges | null,
): string | null {
  const digits = String(pr)
    .trim()
    .replace(/^PR\s*/i, "")
    .replace(/^#/, "");
  if (!/^\d+$/.test(digits)) return null;
  return resolveWorkLink(repo, `PR #${digits}`, explicitUrl, forges);
}

/** Resolves a real safe tracker-item link for `itemKey` in `repo`, or `null` when unavailable. */
export function resolveItemLink(
  repo: string,
  itemKey: string,
  explicitUrl: string | null | undefined,
  forges: Forges | null,
): string | null {
  const trimmed = itemKey.trim();
  if (trimmed === "") return null;
  return resolveWorkLink(repo, trimmed, explicitUrl, forges);
}

/** What a card says when neither its record nor the line's other links give a target's link: what is missing, and where to look, by the name of the repository's tracker. */
export function noLinkText(
  repo: string,
  target: string,
  tracker?: Tracker,
): string {
  if (/^PR #\d+$/.test(target))
    return `No link was recorded for ${target}, and the line holds no other link to ${repo}'s pull requests to work it out from: look ${target} up on its forge.`;
  const { name, where } = itemWords(tracker);
  if (name === null)
    return `No link was recorded for ${target}, and the line holds no other link to ${repo}'s issues to work it out from: look ${target} up there.`;
  return `No link was recorded for ${target}, and the line holds no other ${name} link of ${repo}'s to work it out from: look ${target} up in ${where}.`;
}

function fillLineLinks(
  repo: string,
  links: LineLinks | undefined,
  forges: Forges,
): LineLinks | undefined {
  if (links === undefined) return undefined;
  let changed = false;
  const items = links.items.map((item) => {
    if (item.url !== null) return item;
    const derived = derivedLink(repo, item.key, forges);
    if (derived === null) return item;
    changed = true;
    return { ...item, url: derived };
  });
  return changed ? { ...links, items } : links;
}

/** The line with every target whose record holds no link given the one its other links tell. */
export function withDerivedLinks(line: LineSnapshot): LineSnapshot {
  const forges = forgesOf(line);
  const fill = <
    T extends {
      repo: string;
      target: string;
      url: string | null;
      links?: LineLinks | undefined;
    },
  >(
    x: T,
  ): T => {
    const url = x.url === null ? derivedLink(x.repo, x.target, forges) : x.url;
    const links = fillLineLinks(x.repo, x.links, forges);
    if (url === x.url && links === x.links) return x;
    return {
      ...x,
      url,
      ...(links === undefined ? {} : { links }),
    };
  };
  const ready = line.ready?.map((r) => {
    const links = fillLineLinks(r.repo, r.links, forges);
    const holds = r.mergeEvidence?.dependencyHoldsReleased;
    const nextHolds = holds?.map((h) =>
      h.url === null
        ? { ...h, url: resolveItemLink(h.repo, h.item, null, forges) }
        : h,
    );
    return {
      ...r,
      ...(links === undefined ? {} : { links }),
      ...(r.mergeEvidence === undefined
        ? {}
        : {
            mergeEvidence: {
              ...r.mergeEvidence,
              dependencyHoldsReleased:
                nextHolds ?? r.mergeEvidence.dependencyHoldsReleased,
            },
          }),
    };
  });
  return {
    ...line,
    sessions: line.sessions.map(fill),
    needs: line.needs.map(fill),
    queue: line.queue.map(fill),
    ...(ready === undefined ? {} : { ready }),
  };
}

/** A repository's own page, from its pull request's address or an issue it holds; an issue kept in another repository gives none. */
export function repoHome(
  repo: string,
  url: string | null | undefined,
): string | null {
  const found = url?.match(
    /^(https?:\/\/[^/]+\/([^/]+\/[^/]+))\/(pull|issues)\/\d+$/,
  );
  if (found === null || found === undefined) return null;
  const [, home, path, kind] = found;
  if (home === undefined) return null;
  return kind === "pull" || path?.toLowerCase() === repo.toLowerCase()
    ? home
    : null;
}
