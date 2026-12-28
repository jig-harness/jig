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
  /** How often the Hub asked, whether or not the tracker answered. */
  readonly times: number;
  readonly againAtMs: number;
  readonly told: boolean;
}

type MergesToSettle = ReturnType<RecoveredHubStorage["mergesToSettle"]>;
type AwaitingMerge = MergesToSettle["awaiting"][number];

const teamsOf = ({ linear }: IssueSource, repositoryId: string) =>
  linear?.issueNumbered
    ? linear.teams.filter((team) =>
        teamRepositories(team).some(
          (repository) => repository.repositoryId === repositoryId,
        ),
      )
    : [];

/** What the teams that can place issues in this repository have said so far. */
export function trackerKeysFor(
  source: IssueSource | undefined,
  repositoryId: string,
  byTeam: ReadonlyMap<string, TrackerKeys>,
): TrackerKeys {
  const known = source
    ? teamsOf(source, repositoryId).map(({ teamId }) => byTeam.get(teamId))
    : [];
  return {
    prefixes: known.flatMap((keys) => keys?.prefixes ?? []),
    saidAtMs: Math.min(...known.map((keys) => keys?.saidAtMs ?? -Infinity)),
  };
}

export function createAwaitedIssues(
  nowMs: () => number,
  onWaiting: (workId: string, refused: RefusedCommand) => void,
  teamKeys: Map<string, TrackerKeys>,
) {
  const asked = new Map<string, Asked>();
  const trackerKeys = (source: IssueSource, repositoryId: string) =>
    trackerKeysFor(source, repositoryId, teamKeys);

  /** Ask one team for the issue with this key and read it. */
  async function readFrom(
    teamId: string,
    { linear, refresher }: IssueSource,
    key: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { prefix, number } = keyParts(key);
    const saidAtMs = nowMs();
    const found = await linear?.issueNumbered?.(teamId, Number(number), signal);
    if (!linear || !found) return;
    const earlier = teamKeys.get(teamId)?.prefixes ?? [];
    const prefixes = [...new Set([...earlier, found.teamKey])];
    teamKeys.set(teamId, { prefixes, saidAtMs });
    if (!prefixes.includes(prefix) || found.itemId === undefined) return;
    await refresher.refresh(
      {
        partition: trackerPartition(linear.organizationId),
        target: issueTarget(teamId, found.itemId),
      },
      signal,
    );
  }

  /** Ask every team that can have the issue. One that named its keys after the
   * merge, and not this one, cannot. */
  async function readIssue(
    source: IssueSource,
    repositoryId: string,
    { key, mergedAtMs }: AwaitingMerge,
    signal: AbortSignal,
  ): Promise<void> {
    const { prefix } = keyParts(key);
    for (const { teamId } of teamsOf(source, repositoryId)) {
      const said = teamKeys.get(teamId);
      if (
        !said ||
        said.prefixes.includes(prefix) ||
        (mergedAtMs ?? 0) > said.saidAtMs
      )
        await readFrom(teamId, source, key, signal);
    }
  }

  /** Ask for the issue of one merge, unless that was done a short while ago.
   * Says whether it asked. */
  async function ask(
    workId: string,
    key: string,
    read: () => Promise<void>,
  ): Promise<boolean> {
    const last = asked.get(workId);
    const { times, againAtMs, told } =
      last?.key === key ? last : { times: 0, againAtMs: 0, told: false };
    if (againAtMs > nowMs()) return false;
    await read();
    asked.set(workId, {
      key,
      times: times + 1,
      againAtMs: nowMs() + Math.min(LONGEST_MS, FIRST_MS * 2 ** times),
      told,
    });
    return true;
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
  function forget(prefix: string, left: ReadonlyMap<string, string>): void {
    for (const workId of asked.keys())
      if (workId.startsWith(prefix) && !left.has(workId)) asked.delete(workId);
  }

  /** Read the issues that merges of the repository wait for, and give what the
   * look finds then. A merge whose issue does not turn up is asked about ever
   * more rarely. */
  async function settle(
    source: IssueSource,
    repositoryId: string,
    look: () => MergesToSettle,
    signal: AbortSignal,
  ): Promise<MergesToSettle> {
    const prefix = `pull:${source.forgeId}:${repositoryId}:`;
    let found = look();
    let hasAsked = false;
    for (const merge of found.awaiting) {
      if (signal.aborted) return found;
      const isAsked = await ask(`${prefix}${merge.number}`, merge.key, () =>
        readIssue(source, repositoryId, merge, signal),
      );
      hasAsked ||= isAsked;
    }
    if (signal.aborted) return found;
    // Only an answer of the tracker can have changed what the look found.
    if (hasAsked) found = look();
    const left = new Map(
      found.awaiting.map(({ number, key }) => [`${prefix}${number}`, key]),
    );
    forget(prefix, left);
    for (const [workId, key] of left) tell(workId, key);
    return found;
  }

  return { settle, trackerKeys };
}
