/**
 * How the site's search ranks its index (/search.json): the browser holds
 * the whole index and filters it (scripts/header.ts).
 */

/** One result: a page, a module, a skill, a term. */
export interface SearchEntry {
  kind: string;
  label: string;
  sub: string;
  href: string;
  /** Lower-case words the entry is found by, beside its label. */
  key: string;
}

const FIELDS = ["kind", "label", "sub", "href", "key"] as const;

/** Whether a parsed `/search.json` is an index: a list whose entries all have their fields. */
export function isSearchIndex(body: unknown): body is SearchEntry[] {
  return (
    Array.isArray(body) &&
    body.every(
      (entry: unknown) =>
        typeof entry === "object" &&
        entry !== null &&
        FIELDS.every(
          (f) => typeof (entry as Record<string, unknown>)[f] === "string",
        ),
    )
  );
}

const KIND_RANK: Record<string, number> = {
  Page: 0,
  Feature: 1,
  Module: 1,
  Level: 2,
  Station: 3,
  Scaffolding: 3,
  Skill: 4,
  Agent: 4,
  Term: 5,
};

function score(entry: SearchEntry, q: string, words: string[]): number {
  const label = entry.label.toLowerCase();
  let s: number;
  if (label === q) s = 0;
  else if (label.startsWith(q)) s = 1;
  else if (label.includes(q)) s = 2;
  else if (words.every((w) => entry.key.includes(w) || label.includes(w)))
    s = 3;
  else return -1;
  return s * 10 + (KIND_RANK[entry.kind] ?? 6);
}

/** The entries that answer a query, the closest first. */
export function search(
  entries: readonly SearchEntry[],
  query: string,
  limit = 12,
): SearchEntry[] {
  const q = query.trim().toLowerCase();
  if (!q) return [];
  const words = q.split(/\s+/);
  return entries
    .map((e) => ({ e, s: score(e, q, words) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => a.s - b.s)
    .slice(0, limit)
    .map((x) => x.e);
}

/** The line under the results: what to type, what the keys do, or that nothing matched. */
export function searchStatus(
  loaded: boolean,
  query: string,
  found: number,
): string {
  const typed = query.trim();
  if (!loaded)
    return "Search did not load. Docs, in the menu, lists every page.";
  if (!typed) return "Type a word, a module id (M7) or a skill (drive-pr).";
  return found
    ? "↑ ↓ move · Enter open · Esc close"
    : `Nothing matches “${typed}”. Try a broader word, such as review.`;
}

/** The result an arrow key moves to, around the ends; undefined for any other key. */
export function movedTo(
  key: string,
  selected: number,
  count: number,
): number | undefined {
  const step = { ArrowDown: 1, ArrowUp: -1 }[key];
  if (step === undefined) return undefined;
  return count === 0 ? 0 : (selected + step + count) % count;
}

/** Whether a key opens search: Command or Control and K, or `/` outside a field. */
export function opensSearch(
  event: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean },
  typing: boolean,
): boolean {
  const command = event.metaKey || event.ctrlKey;
  if (event.key === "k") return command;
  return event.key === "/" && !command && !event.altKey && !typing;
}
