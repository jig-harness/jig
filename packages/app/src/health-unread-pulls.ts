// Scope: which pull requests Jig itself could not read, as the rows in view say
// it. A viewer sees here only what Work already shows them.
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { h } from "./dom.ts";
import { recordIdentity } from "./record-presentation.ts";

const NOT_READ =
  /Jig has not read the pull request (since .+? UTC\. The next try is due .+?\.)(?= |$)/;
const SHOWN = 20;

export function unreadPullFacts(
  rows: Iterable<ViewerRowUpdate>,
  live: boolean,
): HTMLElement[] {
  const unread = [...rows]
    .flatMap((row) => {
      const since = row.reason?.match(NOT_READ)?.[1];
      return since ? [{ row, since }] : [];
    })
    // The time comes first in the text, so the longest wait leads.
    .sort((a, b) => (a.since < b.since ? -1 : 1));
  if (!unread.length) return [];
  const more = unread.length - SHOWN;
  return [
    h(
      "section",
      "health-card health-fact",
      h("h3", "", "Pull requests not read"),
      h(
        "p",
        "muted",
        live
          ? "Jig goes on with these by itself after its next read."
          : "As of the last report.",
      ),
      h(
        "ul",
        "health-list",
        ...unread
          .slice(0, SHOWN)
          .map(({ row, since }) =>
            h(
              "li",
              "checking-text",
              recordIdentity(row),
              h("p", "muted", `Not read ${since}`),
            ),
          ),
      ),
      more > 0 && h("p", "muted", `${more} more are in Work.`),
    ),
  ];
}
