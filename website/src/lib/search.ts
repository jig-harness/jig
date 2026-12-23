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
