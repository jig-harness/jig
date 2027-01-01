// Scope: what a person's dispatch or retry does about the pull requests that
// keep an issue from starting. One whose state may be out of date is read
// again first, and a refusal names each that is still in the way and that its
// reader may see.
import { randomInt } from "node:crypto";
import { type HeldAccess, holdsOn } from "../core/viewer/access.ts";
import type { SourceRefresher } from "../intake/index.ts";
import { sourceItemOf } from "../storage/work-id.ts";
import {
  CARRY_OVER_LATE,
  carryClosedPulls,
  type ClosedPullHub,
} from "./closed-pulls.ts";
import { type IssueSource, repoName } from "../program/issue-offers.ts";
import { onlyUnread } from "../storage/linked-pulls.ts";
import type {
  LinkedPull,
  OfferTerms,
  RecoveredHubStorage,
} from "../storage/index.ts";

type Hub = Pick<RecoveredHubStorage, "linkedPullsInTheWay">;
type Words = Pick<RefusalReader, "nameOf" | "mayRead">;

/** How a request reads and names the pull requests in its way. */
export interface PullReader {
  /** Without it nothing is read again. */
  readonly refresher?: Pick<SourceRefresher, "refresh"> | undefined;
  /** `owner/name` of a configured repository, by the forge's id of it. */
  nameOf(repositoryId: string): string | undefined;
}

/** The same, for the person who reads the refusal. Made by `forOperator` or
 * `forViewer`, so whatever words a refusal says who reads it. */
export interface RefusalReader extends PullReader {
  /** Whether the refusal may tell of a pull request in this repository. */
  mayRead(repository: string | undefined): boolean;
}

/** The operator at the Hub's own command line, who may read everything. */
export const forOperator = (reader: PullReader): RefusalReader => ({
  refresher: reader.refresher,
  nameOf: (repositoryId) => reader.nameOf(repositoryId),
  mayRead: () => true,
});

/** A signed-in person. The access is checked when the refusal is worded, since
 * a read may have come between. */
export const forViewer = <
  A extends Pick<HeldAccess, "repositories" | "capabilities" | "parts">,
>(
  reader: PullReader,
  access: A,
  verifyAccess: (access: A) => { readonly ok: boolean },
): RefusalReader => ({
  refresher: reader.refresher,
  nameOf: (repositoryId) => reader.nameOf(repositoryId),
  mayRead: (repository) =>
    repository !== undefined &&
    holdsOn(access, "work.read", repository) &&
    verifyAccess(access).ok,
});

/** At most this many pull requests are read again for one request. */
const MAX_READS = 4;
/** A refusal's reason stays below the protocol's 512 characters, with room
 * for the capital and full stop of `asSentence`. */
const MAX_REASON = 500;

export const pullReaderOf = (
  source: Pick<IssueSource, "refresher" | "repositories"> | undefined,
): PullReader => ({
  refresher: source?.refresher,
  nameOf(repositoryId) {
    const repository = source?.repositories.find(
      (configured) => configured.repositoryId === repositoryId,
    );
    return repository && repoName(repository);
  },
});

export interface PullsInTheWay {
  readonly pulls: readonly LinkedPull[];
  /** Those that could not be read again. */
  readonly unread: readonly LinkedPull[];
}

/** A refusal, with the words a person reads when the code alone says too little. */
export interface Obstacle {
  readonly code: string;
  readonly reason?: string;
}

const samePull = (one: LinkedPull, other: LinkedPull) =>
  one.partition === other.partition && one.target === other.target;

/** These pull requests in their order, beginning at a random one. */
function rotated(pulls: readonly LinkedPull[]): readonly LinkedPull[] {
  const start = pulls.length > 1 ? randomInt(pulls.length) : 0;
  return [...pulls.slice(start), ...pulls.slice(0, start)];
}

/** Read again each pull request in the way whose state may be out of date,
 * then tell which are still in the way. When more than `MAX_READS` are, those
 * the reader may see come first, so what is said of them does not depend on
 * the others. Each group starts at a random one, so those that cannot be read
 * do not keep the others from ever being read. All are read side by side, so
 * the refusal takes as long as one read, however many there are. Of those
 * whose own list is not known whole, one read of the issue itself tells. */
export async function pullsAfterReading(
  hub: Hub,
  { refresher, nameOf, mayRead }: RefusalReader,
  workId: string,
  signal: AbortSignal,
  issueIsReadNext = false,
): Promise<PullsInTheWay> {
  const inTheWay = hub.linkedPullsInTheWay(workId);
  const all = inTheWay.filter((pull) => !pull.current && !onlyUnread(pull));
  const { seen = [], unseen = [] } = Object.groupBy(all, (pull) =>
    mayRead(nameOf(pull.repositoryId)) ? "seen" : "unseen",
  );
  const stale = [...rotated(seen), ...rotated(unseen)].slice(
    0,
    refresher ? MAX_READS : 0,
  );
  // A link that a read showed is not left to the issue's next read.
  const isAsked = ({ doubt, issueDueAtMs }: LinkedPull) =>
    issueDueAtMs !== undefined && !(issueIsReadNext && doubt);
  const issue = inTheWay.some(isAsked) ? sourceItemOf(workId) : undefined;
  const issueRead =
    issue &&
    refresher?.refresh(
      { partition: issue.partition, target: issue.item },
      signal,
      "pickup",
    );
  const isRead = await Promise.all(
    stale.map(async ({ partition, target }) => {
      if (signal.aborted) return false;
      const result = await refresher?.refresh(
        { partition, target },
        signal,
        "pickup",
      );
      return result?.kind === "refreshed";
    }),
  );
  await issueRead;
  if (!issueIsReadNext) await readDoubted(hub, { refresher }, workId, signal);
  return {
    pulls: hub.linkedPullsInTheWay(workId),
    unread: stale.filter((_, index) => !isRead[index]),
  };
}

/** Read once more the pull requests that only may close the issue, now that the
 * issue's own list does not tell. A dispatch goes past those that stay unread,
 * and is refused when one turns out to close the issue. */
export async function readDoubted(
  hub: Hub,
  { refresher }: Pick<PullReader, "refresher">,
  workId: string,
  signal: AbortSignal,
): Promise<void> {
  const doubted = hub.linkedPullsInTheWay(workId).filter(onlyUnread);
  await Promise.all(
    rotated(doubted)
      .slice(0, MAX_READS)
      .map(({ partition, target }) =>
        refresher?.refresh({ partition, target }, signal, "pickup"),
      ),
  );
}

/** Stands for every pull request that the reader may not see, without their
 * number or anything else about them. */
const UNSEEN = "one or more that you may not see";

/** Why the issue cannot start: the pull requests in the way that the reader
 * may see, by name, as many as fit in a reason; the rest are counted. */
export function pullOpenReason(
  { pulls, unread }: PullsInTheWay,
  { nameOf, mayRead }: Words,
): string {
  const seen = pulls.filter(({ repositoryId }) =>
    mayRead(nameOf(repositoryId)),
  );
  const each = seen.map((pull) => {
    const repository = nameOf(pull.repositoryId);
    const name = repository
      ? `${repository}#${pull.number}`
      : `#${pull.number} of repository ${pull.repositoryId}`;
    if (pull.doubt !== undefined && pull.doubt !== "named") return name;
    return pull.current
      ? `${name} is open`
      : unread.some((other) => samePull(pull, other))
        ? `${name} changed and could not be read again`
        : `${name} changed since the Hub read it`;
  });
  if (pulls.length === 0)
    return "a pull request that says it closes this issue may still land; try again";
  const lead = pulls.every(({ doubt }) => doubt && doubt !== "named")
    ? "the Hub could not read every issue that a pull request closes, and it may close this one: "
    : "a pull request that says it closes this issue may still land: ";
  if (each.length === 0) return `${lead}${UNSEEN}`;
  const unseen = seen.length < pulls.length ? `; and ${UNSEEN}` : "";
  const fitting = (shown: number) => {
    const rest = each.length - shown;
    const more = rest === 0 ? "" : `; and ${rest} more`;
    return `${lead}${each.slice(0, shown).join("; ")}${more}${unseen}`;
  };
  let shown = each.length;
  while (shown > 1 && fitting(shown).length > MAX_REASON) shown -= 1;
  return fitting(shown);
}

/** A reason as a person reads it on its own. */
export const asSentence = (reason: string) =>
  `${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`;

/** What a dispatch went past: the pull requests that may close the issue and
 * could not be read whole, as the person reads it in the answer. */
export function passedPulls(
  hub: Hub,
  reader: Words,
  workId: string,
): string | undefined {
  const pulls = hub.linkedPullsInTheWay(workId).filter(onlyUnread);
  return pulls.length > 0
    ? asSentence(pullOpenReason({ pulls, unread: [] }, reader))
    : undefined;
}

/** The pull-open refusal as it stands now, without reading anything. */
const pullOpenNow = (hub: Hub, reader: Words, workId: string): Obstacle => ({
  code: "pull-open",
  reason: pullOpenReason(
    { pulls: hub.linkedPullsInTheWay(workId), unread: [] },
    reader,
  ),
});

export type OfferHub = Hub &
  ClosedPullHub &
  Pick<RecoveredHubStorage, "offerObstacle">;

/** A storage refusal as a person reads it: `pull-open` names the pull requests
 * that the reader may see. */
export const obstacleOf = (
  code: string,
  hub: Hub,
  reader: Words,
  workId: string,
): Obstacle =>
  code === "pull-open" ? pullOpenNow(hub, reader, workId) : { code };

/** What `offerObstacle` refuses, after a closed pull request was carried over
 * and those in the way whose state may be out of date were read again. Reading
 * a pull request does not end an offer on the issue, so this may come before
 * the issue's own read. A caller that reads the issue next anyway says so: that
 * read then tells of the pull requests that only may close the issue, and the
 * offer itself is refused if it does not free the issue. All that ask are
 * people, so pull requests that only may close the issue do not refuse it. */
export async function offerObstacleAfterReading(
  hub: OfferHub,
  reader: RefusalReader,
  work: Pick<OfferTerms, "workId" | "target" | "targets">,
  signal: AbortSignal,
  issueIsReadNext = false,
): Promise<Obstacle | undefined> {
  let free = hub.offerObstacle(work);
  if (free.ok) return undefined;
  if (free.code === "already-published" || free.code === "pull-open") {
    const { workId } = work;
    if (!(await carryClosedPulls(hub, workId, "dispatch", signal)))
      return { code: "busy", reason: CARRY_OVER_LATE };
    free = hub.offerObstacle(work);
    if (free.ok) return undefined;
  }
  if (free.code !== "pull-open") return { code: free.code };
  const inTheWay = await pullsAfterReading(
    hub,
    reader,
    work.workId,
    signal,
    issueIsReadNext,
  );
  const { pulls } = inTheWay;
  const isDoubtOnly = pulls.length > 0 && pulls.every(({ doubt }) => doubt);
  if (issueIsReadNext && isDoubtOnly) return undefined;
  if (!pulls.every(onlyUnread))
    return { code: "pull-open", reason: pullOpenReason(inTheWay, reader) };
  const again = hub.offerObstacle({ ...work, byPerson: true });
  if (again.ok) return undefined;
  return obstacleOf(again.code, hub, reader, work.workId);
}
