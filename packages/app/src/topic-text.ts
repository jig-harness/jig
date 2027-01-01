// Scope: how the words of a topic are drawn: as the characters they are. The
// one thing that becomes a link is the address of an issue or a pull request on
// GitHub. Its title comes from the rows that this person reads under their own
// rights, and a topic gives nobody a title by itself.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { h, sourceLink } from "./dom.ts";
import { revealProse } from "./prose.ts";

type Rows = ReadonlyMap<string, ViewerRowUpdate>;

const SUBJECT =
  /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)(?![\w/#?&=%-])/g;

const titlesOf = new WeakMap<Rows, ReadonlyMap<string, string>>();

/** The titles that this person can read, by the address of what they name. The
 * title of a row is that of its own address, and never of what is linked to it. */
function titles(rows: Rows): ReadonlyMap<string, string> {
  const known = titlesOf.get(rows);
  if (known) return known;
  const found = new Map<string, string>();
  for (const row of rows.values())
    if (row.url && row.title) found.set(row.url.toLowerCase(), row.title);
  titlesOf.set(rows, found);
  return found;
}

export function topicText(
  text: string,
  rows: Rows | undefined,
): (HTMLElement | string)[] {
  const parts: (HTMLElement | string)[] = [];
  let from = 0;
  for (const match of text.matchAll(SUBJECT)) {
    const [url, repo, number] = match;
    const title = rows && titles(rows).get(url.toLowerCase());
    parts.push(
      revealProse(text.slice(from, match.index)),
      sourceLink(
        title ? `${revealProse(title)} (${repo}#${number})` : url,
        url,
      ),
    );
    from = match.index + url.length;
  }
  return [...parts, revealProse(text.slice(from))];
}

const ADDRESS = /https:\/\/[^\s<>"'`]+/g;

/** The address that a link opens, as the browser reads it, so letters that only
 * look like others are seen. One with a name before an @ is no link: it shows
 * one host and opens another. */
function realAddress(text: string): string | undefined {
  if (!URL.canParse(text)) return undefined;
  const url = new URL(text);
  if (url.username || url.password) return undefined;
  return url.href === `${text}/` ? text : url.href;
}

/** The words of a task's step. Each address of the web is a link that shows
 * where it goes, and nothing else is one. */
export function stepText(text: string): (HTMLElement | string)[] {
  const parts: (HTMLElement | string)[] = [];
  let from = 0;
  for (const match of text.matchAll(ADDRESS)) {
    const [found] = match;
    const closes = found.includes("(") ? /[.,;:!?\]}]+$/ : /[.,;:!?\])}]+$/;
    const written = found.replace(closes, "");
    const address = realAddress(written);
    if (address === undefined) continue;
    parts.push(
      revealProse(text.slice(from, match.index)),
      sourceLink(address, address),
    );
    from = match.index + written.length;
  }
  return [...parts, revealProse(text.slice(from))];
}

/** A paragraph of an agent's words. */
export const spoken = (
  text: string | null,
  rows: Rows | undefined,
  className = "",
): HTMLElement =>
  h(
    "p",
    `topic-text ${className}`.trimEnd(),
    ...(text === null ? ["Words not shown any more"] : topicText(text, rows)),
  );
