// Scope: the pull requests that a forge says close an issue, as something that
// keeps new work on the issue from starting while one of them may still land.
import { sql } from "drizzle-orm/sql";
import {
  type ClosingDoubt,
  type DoubtedPull,
  doubtedPulls,
} from "./closing-unread.ts";
import { first, type Queries, storedInteger } from "./connection.ts";
import { newestConfirmation } from "./source-events.ts";
import { latestGap, readUpToDate } from "./source-reads.ts";
import type { SourceTarget } from "./source-model.ts";
import { sourceItemOf } from "./work-id.ts";

/** A pull request that keeps new work on an issue from starting. */
export interface LinkedPull {
  readonly partition: string;
  readonly target: string;
  /** The forge's id of the pull request's repository. */
  readonly repositoryId: string;
  readonly number: number;
  /** Whether the Hub read it after every change it heard of. When not, its
   * state may be out of date, and reading it again may free the issue. */
  readonly current: boolean;
  /** Set when the Hub does not know every issue that it closes: why it may
   * close this one too. */
  readonly doubt?: ClosingDoubt;
  /** Set when a read of the issue may free it: when that is due. */
  readonly issueDueAtMs?: number;
}

const samePull = (one: SourceTarget, other: SourceTarget) =>
  one.partition === other.partition && one.target === other.target;

/** Whether only a list that nobody could read whole speaks for this pull
 * request. One that the issue itself names is known to close it. */
export const onlyUnread = ({ doubt }: LinkedPull): boolean =>
  doubt !== undefined && doubt !== "named";

/** How an offer keeps which pull requests its dispatch went past. */
export const pullName = ({ repositoryId, number }: LinkedPull): string =>
  `${repositoryId}:${number}`;

/** When the last read that this source revision stands for was made. */
function shownAt(
  tx: Queries,
  { partition, target }: SourceTarget,
  sourceRevision: number,
): number {
  const row = first<{ observed: bigint | null }>(
    tx,
    sql`SELECT MAX(occurred_ms) AS observed FROM event_record
      WHERE p=${partition} AND family='trusted-confirmation' AND entity=${target}
        AND json_extract(body,'$.sourceRevision')=${sourceRevision}`,
  );
  return storedInteger(row?.observed ?? 0, "event_record.occurred_ms");
}

/** A pull request that a read showed to close the issue, unless its list is
 * not known whole and the issue's own list, newer than the doubt and than the
 * read that showed the link, leaves it out. That list counts once the last read
 * failed, since the pull request may be closed and never be readable again, or
 * once a later read no longer showed the link. */
function unlessLeftOut(
  tx: Queries,
  { shownBy, ...pull }: LinkedPull & { readonly shownBy: number },
  unread: readonly DoubtedPull[],
): readonly LinkedPull[] {
  const own = unread.find((other) => samePull(pull, other));
  if (!own) return [pull];
  const isShown =
    own.isDormant ||
    newestConfirmation(tx, pull)?.body.sourceRevision === shownBy;
  if (isShown && !latestGap(tx, pull)?.open) return [pull];
  const { doubt, listedAtMs, issueDueAtMs } = own;
  return doubt || listedAtMs <= shownAt(tx, pull, shownBy)
    ? [{ ...pull, issueDueAtMs }]
    : [];
}

/** The pull requests that keep new work on this issue from starting: each
 * that its forge says closes the issue and is open, or was not read since its
 * last change. A merged one is final, and a closed one read up to date can no
 * longer land. Only the forge's own closing references count; a link that a
 * person or a title states does not. A pull request whose list of them the Hub
 * could not read whole is in the way too, until the issue's own newer list
 * leaves it out. That list also outweighs a link once the pull request itself
 * can no longer be read, or its last read no longer showed the link. */
export function linkedPullsInTheWay(
  tx: Queries,
  workId: string,
): readonly LinkedPull[] {
  const ref = workId.startsWith("issue:") ? sourceItemOf(workId) : undefined;
  if (!ref) return [];
  const linked = tx
    .all<{
      partition: string;
      target: string;
      state: string | null;
      repo: string;
      number: number | bigint;
      revision: string;
    }>(
      sql`SELECT e.p AS partition,e.item AS target,b.source_state AS state,
          b.repo AS repo,b.pr_number AS number,e.source_rev AS revision
        FROM item_edge AS e
        JOIN source_item AS b ON b.p=e.p AND b.item=e.item AND b.source_kind='pull'
        WHERE e.peer_p=${ref.partition} AND e.peer=${ref.item} AND e.relation='closes'
          AND json_extract(e.assertion_source,'$[2]')='closing-references'
        ORDER BY b.repo,b.pr_number`,
    )
    .flatMap(({ partition, target, state, repo, number, revision }) => {
      if (state === "merged") return [];
      const current = readUpToDate(tx, { partition, target });
      if (state === "closed" && current) return [];
      const pull = { partition, target, repositoryId: repo, current };
      return [{ ...pull, number: Number(number), shownBy: Number(revision) }];
    });
  const issue = { partition: ref.partition, target: ref.item };
  const unread = doubtedPulls(tx, issue);
  const doubted = unread.flatMap(
    ({ doubt, isDormant, listedAtMs: _, ...pull }) =>
      doubt && !isDormant && !linked.some((other) => samePull(pull, other))
        ? [{ ...pull, doubt, current: false }]
        : [],
  );
  return [
    ...linked.flatMap((pull) => unlessLeftOut(tx, pull, unread)),
    ...doubted,
  ];
}

/** Whether it is time to read the issue again, since its newer list may tell
 * that no pull request closes it. */
export const closersDue = (
  db: Queries,
  workId: string,
  nowMs: number,
): boolean =>
  linkedPullsInTheWay(db, workId).some(
    ({ issueDueAtMs }) => issueDueAtMs !== undefined && issueDueAtMs <= nowMs,
  );

/** Whether a pull request keeps new work on this issue from starting. A
 * person's own dispatch goes past those that only may close it. */
export const linkedPullOpen = (
  tx: Queries,
  workId: string,
  goesPast: (pull: LinkedPull) => boolean = () => false,
): boolean =>
  linkedPullsInTheWay(tx, workId).some(
    (pull) => !(onlyUnread(pull) && goesPast(pull)),
  );
