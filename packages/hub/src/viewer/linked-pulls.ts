// Scope: what a person's dispatch or retry does about the pull requests that
// keep an issue from starting. One whose state may be out of date is read
// again first, and a refusal names each that is still in the way.
import type { SourceRefresher } from "../intake/index.ts";
import { type IssueSource, repoName } from "../program/issue-offers.ts";
import type {
  LinkedPull,
  OfferTerms,
  RecoveredHubStorage,
} from "../storage/index.ts";

type Hub = Pick<RecoveredHubStorage, "linkedPullsInTheWay">;

/** How a request reads and names the pull requests in its way. */
export interface PullReader {
  /** Without it nothing is read again. */
  readonly refresher?: Pick<SourceRefresher, "refresh"> | undefined;
  /** `owner/name` of a configured repository, by the forge's id of it. */
  nameOf(repositoryId: string): string | undefined;
}

/** At most this many pull requests are read again for one request. */
const MAX_READS = 4;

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

/** Read again each pull request in the way whose state may be out of date,
 * then tell which are still in the way. */
export async function pullsAfterReading(
  hub: Hub,
  { refresher }: PullReader,
  workId: string,
  signal: AbortSignal,
): Promise<PullsInTheWay> {
  const stale = hub
    .linkedPullsInTheWay(workId)
    .filter(({ current }) => !current)
    .slice(0, refresher ? MAX_READS : 0);
  const unread: LinkedPull[] = [];
  for (const pull of stale) {
    const { partition, target } = pull;
    const result = signal.aborted
      ? undefined
      : await refresher?.refresh({ partition, target }, signal, "pickup");
    if (result?.kind !== "refreshed") unread.push(pull);
  }
  return { pulls: hub.linkedPullsInTheWay(workId), unread };
}

/** Why the issue cannot start: each pull request in the way, by name. */
export function pullOpenReason(
  { pulls, unread }: PullsInTheWay,
  { nameOf }: Pick<PullReader, "nameOf">,
): string {
  const each = pulls.map((pull) => {
    const repository = nameOf(pull.repositoryId);
    const name = repository
      ? `${repository}#${pull.number}`
      : `#${pull.number} of repository ${pull.repositoryId}`;
    return pull.current
      ? `${name} is open`
      : unread.some((other) => samePull(pull, other))
        ? `${name} changed and could not be read again`
        : `${name} changed since the Hub read it`;
  });
  return each.length === 0
    ? "a pull request that says it closes this issue may still land; try again"
    : `a pull request that says it closes this issue may still land: ${each.join("; ")}`;
}

/** A reason as a person reads it on its own. */
export const asSentence = (reason: string) =>
  `${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`;

/** The pull-open refusal as it stands now, without reading anything. */
const pullOpenNow = (
  hub: Hub,
  reader: Pick<PullReader, "nameOf">,
  workId: string,
): Obstacle => ({
  code: "pull-open",
  reason: pullOpenReason(
    { pulls: hub.linkedPullsInTheWay(workId), unread: [] },
    reader,
  ),
});

/** A storage refusal as a person reads it: `pull-open` names its pull requests. */
export const obstacleOf = (
  code: string,
  hub: Hub,
  reader: Pick<PullReader, "nameOf">,
  workId: string,
): Obstacle =>
  code === "pull-open" ? pullOpenNow(hub, reader, workId) : { code };

/** What `offerObstacle` refuses, after the pull requests in the way whose
 * state may be out of date were read again. Reading a pull request does not
 * end an offer on the issue, so this may come before the issue's own read. */
export async function offerObstacleAfterReading(
  hub: Hub & Pick<RecoveredHubStorage, "offerObstacle">,
  reader: PullReader,
  work: Pick<OfferTerms, "workId" | "target" | "targets">,
  signal: AbortSignal,
): Promise<Obstacle | undefined> {
  const free = hub.offerObstacle(work);
  if (free.ok) return undefined;
  if (free.code !== "pull-open") return { code: free.code };
  const inTheWay = await pullsAfterReading(hub, reader, work.workId, signal);
  if (inTheWay.pulls.length > 0)
    return { code: "pull-open", reason: pullOpenReason(inTheWay, reader) };
  const again = hub.offerObstacle(work);
  if (again.ok) return undefined;
  return obstacleOf(again.code, hub, reader, work.workId);
}
