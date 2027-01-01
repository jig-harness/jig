// Scope: work that waits while the Hub sends no Inbox item of its own for it:
// what a person has to decide, and the pull requests that only wait behind the
// card of a check that is red on their base branch.
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import type { LiveState } from "./live-viewer.ts";
import { reviewAsked } from "./review-asked.ts";
import { isSharedWait, waitsOnlyForBase } from "./standing-wait-card.ts";

/** The kinds of item that cover a wait for a person. */
const COVERS: ReadonlySet<ViewerInboxItem["category"]> = new Set([
  "needs-decision",
  "review-ready",
  "budget-exhausted",
]);

export interface UnaskedWork {
  /** Waits for a decision that no Inbox item covers. */
  readonly decisions: readonly ViewerRowUpdate[];
  /** Waits for a check of the base branch, whose card names another pull
   * request. Nobody can answer anything there. */
  readonly behindBase: readonly ViewerRowUpdate[];
}

/** Work that waits for a person and has no Inbox item that covers the wait. The
 * card of a red base covers that wait only, not a second one of its pull
 * request. A review that was asked of the person stands in their Inbox, and
 * while its pull request has a conflict there is nothing else to decide. */
export function unaskedWork(
  view: LiveState["view"],
  authority?: LiveState["authority"],
): UnaskedWork {
  const items = [...(view?.inbox.values() ?? [])].filter(({ category }) =>
    COVERS.has(category),
  );
  const shared = items.filter(isSharedWait);
  const covered = new Set(
    items.filter((item) => !isSharedWait(item)).map(({ workId }) => workId),
  );
  const onCard = new Set(shared.map(({ workId }) => workId));
  const redRepos = new Set(shared.map(({ repoId }) => repoId));
  const waiting = [...(view?.rows.values() ?? [])].filter(
    (row) =>
      row.blockerKinds?.includes("human-decision") &&
      !covered.has(row.workId) &&
      !(row.blockerKinds.includes("conflict") && reviewAsked(row, authority)),
  );
  const isBehind = (row: ViewerRowUpdate) =>
    redRepos.has(row.repoId) && waitsOnlyForBase(row);
  return {
    decisions: waiting.filter((row) => !isBehind(row)),
    behindBase: waiting.filter(
      (row) => isBehind(row) && !onCard.has(row.workId),
    ),
  };
}
