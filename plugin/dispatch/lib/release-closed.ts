/**
 * Which owed releases' tracker items are closed. A person may settle a
 * release on its tracker item (tag it by hand and close the item, or close
 * it as not planned): a closed item leaves nothing for the line to ask, so
 * its release need is retired.
 *
 * One batched read of the items whose tag check is due (`dueReleases`, at
 * most twenty every five minutes a repository), through the tracker's own
 * adapter (`issuesByKeys`: on GitHub one GraphQL request per fifty items),
 * held to the tick's bound. An item the tracker does not return is left
 * open: no answer retires nothing.
 */
import type { Tracker } from "../../skills/do-item/scripts/lib/tracker/port.ts";
import { readFailureOf } from "./read-failures.ts";
import type { RepoReport } from "./types.ts";
import { failed, ok, type Outcome } from "../../shared/outcome.ts";
import { currentMs } from "../../shared/time.ts";
import { OutboundError } from "../../shared/outbound/failure.ts";
import {
  boundAt,
  ended,
  passedBefore,
  type TickBound,
  within,
} from "./sources/bounded.ts";

/** The tracker's closed state types: done, canceled or closed as a duplicate. */
const CLOSED: ReadonlySet<string> = new Set([
  "completed",
  "canceled",
  "duplicate",
]);

/** How long one read of the items may take when the tick gives no bound. */
const READ_LIMIT_MS = 20_000;

/** Reads which of `items` the tracker holds closed. */
export type ClosedItems = (
  items: readonly string[],
  bound?: TickBound,
) => Promise<Outcome<Set<string>, "refused">>;

/** The closed-item reader of the tracker `open` gives: the tick's own where it opened one, else one opened for this read, only once an item is due. */
export function closedReleaseItems(
  open: () => Pick<Tracker, "issuesByKeys">,
): ClosedItems {
  return async (items, bound) => {
    if (items.length === 0) return ok(new Set());
    const held = bound ?? boundAt(currentMs() + READ_LIMIT_MS);
    if (held !== undefined && ended(held))
      return failed(
        "refused",
        passedBefore("the release items were read"),
        new OutboundError("unreachable", "stopped at the tick's deadline"),
      );
    try {
      const read = open().issuesByKeys(items);
      const facts = held === undefined ? await read : await within(read, held);
      return ok(
        new Set(
          items.filter((item) => {
            const fact = facts.get(item);
            return fact !== undefined && CLOSED.has(fact.stateType);
          }),
        ),
      );
    } catch (error) {
      return failed(
        "refused",
        `the release items did not read: ${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    }
  };
}

/**
 * `read`, whose failure goes on `report` as the tracker's own record and
 * reads as no item closed: the tags this tick read stand, and the items are
 * read again at their next check.
 */
export function reportedClosedReads(
  read: ClosedItems,
  report: Pick<RepoReport, "records">,
  slug: string,
): ClosedItems {
  return async (items, bound) => {
    const closed = await read(items, bound);
    if (closed.ok) return closed;
    const failure = readFailureOf(closed.failure);
    report.records.push({
      record: "tracker",
      source: `${slug} release items`,
      ok: false,
      detail: `Keeping the release items' previous reading: ${closed.failure.reason}`,
      ...(failure === undefined ? {} : { failure }),
    });
    return ok(new Set());
  };
}
