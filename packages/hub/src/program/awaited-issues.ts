// Scope: the merges of listed authors that wait for a tracker issue the Hub
// has not read: ask the tracker for that issue, and tell who still waits. The
// storage decides which merge waits, and adopts it once the issue is there.
import { issueTarget } from "../intake/index.ts";
import {
  type RecoveredHubStorage,
  trackerPartition,
} from "../storage/index.ts";
import { keyParts, type TrackerKeys } from "../storage/awaited-issue.ts";
import { RefusedCommand } from "./administration-input.ts";
import { type IssueSource, teamRepositories } from "./issue-offers.ts";

const FIRST_MS = 600_000;
const LONGEST_MS = 86_400_000;

interface Asked {
  readonly key: string;
  /** How often the tracker answered and the merge still waited. */
  readonly answers: number;
  readonly againAtMs: number;
  readonly told: boolean;
}

export function createAwaitedIssues(
  storage: Pick<RecoveredHubStorage, "mergesAwaitingIssue">,
  nowMs: () => number,
  onWaiting: (workId: string, refused: RefusedCommand) => void,
) {
  /** What the keys of each Linear team begin with, once Linear said it. */
  const teamKeys = new Map<string, string>();
  const asked = new Map<string, Asked>();

  const teamsOf = ({ linear }: IssueSource, repositoryId: string) =>
    linear?.issueNumbered
      ? linear.teams.filter((team) =>
          teamRepositories(team).some(
            (repository) => repository.repositoryId === repositoryId,
          ),
        )
      : [];

  function trackerKeys(source: IssueSource, repositoryId: string): TrackerKeys {
    const known = teamsOf(source, repositoryId).map(({ teamId }) =>
      teamKeys.get(teamId),
    );
    return known.every((key) => key !== undefined) ? known : "any";
  }

  /** Ask one team for the issue with this key and read it. False when Linear
   * gave no answer. */
  async function readFrom(
    teamId: string,
    { linear, refresher }: IssueSource,
    key: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const { prefix, number } = keyParts(key);
    const found = await linear?.issueNumbered?.(teamId, Number(number), signal);
    if (!linear || !found) return false;
    teamKeys.set(teamId, found.teamKey);
    if (found.teamKey !== prefix || found.itemId === undefined) return true;
    const { kind } = await refresher.refresh(
      {
        partition: trackerPartition(linear.organizationId),
        target: issueTarget(teamId, found.itemId),
      },
      signal,
    );
    return kind === "refreshed" || kind === "absent";
  }

  /** Whether every team that can have the issue answered. */
  async function readIssue(
    source: IssueSource,
    repositoryId: string,
    key: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    const { prefix } = keyParts(key);
    let answered = true;
    for (const { teamId } of teamsOf(source, repositoryId))
      if ((teamKeys.get(teamId) ?? prefix) === prefix)
        answered = (await readFrom(teamId, source, key, signal)) && answered;
    return answered;
  }

  /** Ask for the issue of one merge, unless that was done a short while ago. */
  async function ask(
    workId: string,
    key: string,
    read: () => Promise<boolean>,
  ): Promise<void> {
    const last = asked.get(workId);
    const { answers, againAtMs, told } =
      last?.key === key ? last : { answers: 0, againAtMs: 0, told: false };
    if (againAtMs > nowMs()) return;
    const count = answers + ((await read()) ? 1 : 0);
    const waitMs = FIRST_MS * 2 ** Math.max(0, count - 1);
    asked.set(workId, {
      key,
      answers: count,
      againAtMs: nowMs() + Math.min(LONGEST_MS, waitMs),
      told,
    });
  }

  function tell(workId: string, key: string): void {
    const entry = asked.get(workId);
    if (entry?.key !== key || entry.told) return;
    asked.set(workId, { ...entry, told: true });
    onWaiting(
      workId,
      new RefusedCommand(
        "issue-unread",
        `it names ${key}, which the Hub has not read as an issue of the repository`,
      ),
    );
  }

  /** Drop the merges of a repository that no longer wait. */
  function forget(prefix: string, left?: ReadonlyMap<string, string>): void {
    for (const workId of asked.keys())
      if (workId.startsWith(prefix) && !left?.has(workId)) asked.delete(workId);
  }

  /** Read the issues that merges of the repository wait for. A merge whose
   * issue does not turn up is asked about ever more rarely. */
  async function settle(
    source: IssueSource,
    repositoryId: string,
    baseBranch: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { forgeId } = source;
    const prefix = `pull:${forgeId}:${repositoryId}:`;
    const waiting = () =>
      storage.mergesAwaitingIssue(
        forgeId,
        repositoryId,
        baseBranch,
        trackerKeys(source, repositoryId),
      );
    const found = waiting();
    if (!found.length) return forget(prefix);
    for (const { number, key } of found) {
      if (signal.aborted) return;
      await ask(`${prefix}${number}`, key, () =>
        readIssue(source, repositoryId, key, signal),
      );
    }
    if (signal.aborted) return;
    const left = new Map(
      waiting().map(({ number, key }) => [`${prefix}${number}`, key]),
    );
    forget(prefix, left);
    for (const [workId, key] of left) tell(workId, key);
  }

  return { settle, trackerKeys };
}
