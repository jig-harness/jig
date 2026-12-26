// Scope: the merges of listed authors that wait for a tracker issue the Hub
// has not read: ask the tracker for that issue, and tell who still waits. The
// storage decides which merge waits, and adopts it once the issue is there.
import { issueTarget } from "../intake/index.ts";
import {
  type RecoveredHubStorage,
  type SourceItemRef,
  trackerPartition,
} from "../storage/index.ts";
import { keyParts, type TrackerKeys } from "../storage/awaited-issue.ts";
import { RefusedCommand } from "./administration-input.ts";
import {
  type IssueSource,
  teamRepositories,
  type TrackerIssueSource,
  trackerSources,
} from "./issue-offers.ts";

const FIRST_MS = 600_000;
const LONGEST_MS = 86_400_000;

interface Asked {
  readonly key: string;
  /** How often the Hub asked, whether or not the tracker answered. */
  readonly times: number;
  readonly againAtMs: number;
  readonly told: boolean;
}

interface TrackerNamespace {
  readonly tracker: TrackerIssueSource;
  readonly teamId: string;
  readonly configuredKey: string | undefined;
  readonly storageKey: string;
}

type AwaitingMerge = ReturnType<
  RecoveredHubStorage["mergesAwaitingIssue"]
>[number];

const namespacesOf = (
  source: IssueSource,
  repositoryId: string,
): readonly TrackerNamespace[] =>
  trackerSources(source).flatMap((tracker) =>
    tracker.issueNumbered
      ? tracker.teams
          .filter((team) =>
            teamRepositories(team).some(
              (repository) => repository.repositoryId === repositoryId,
            ),
          )
          .map(({ teamId, key }) => ({
            tracker,
            teamId,
            configuredKey: key?.toUpperCase(),
            storageKey: `${tracker.organizationId}\0${teamId}`,
          }))
      : [],
  );

function configuredPartitions(
  source: IssueSource,
  repositoryId: string,
): readonly string[] {
  const partitions = [trackerPartition(source.forgeId)];
  for (const tracker of trackerSources(source)) {
    const mapped = tracker.teams.some((team) =>
      teamRepositories(team).some(
        (repository) => repository.repositoryId === repositoryId,
      ),
    );
    if (mapped) partitions.push(trackerPartition(tracker.organizationId));
  }
  return [...new Set(partitions)];
}

type KeyAliases = Readonly<Record<string, readonly SourceItemRef[]>>;

function mergeAliases(
  ...maps: readonly (KeyAliases | undefined)[]
): KeyAliases | undefined {
  const merged = new Map<string, Map<string, SourceItemRef>>();
  for (const map of maps) {
    if (!map) continue;
    for (const [key, refs] of Object.entries(map)) {
      let byRef = merged.get(key);
      if (!byRef) {
        byRef = new Map();
        merged.set(key, byRef);
      }
      for (const ref of refs) byRef.set(`${ref.partition}\0${ref.item}`, ref);
    }
  }
  if (!merged.size) return undefined;
  return Object.fromEntries(
    [...merged.entries()].map(([key, refs]) => [key, [...refs.values()]]),
  );
}

/** What the trackers that can place issues in this repository have said so far. */
export function trackerKeysFor(
  source: IssueSource | undefined,
  repositoryId: string,
  byTeam: ReadonlyMap<string, TrackerKeys>,
): TrackerKeys {
  if (!source) return { prefixes: [], saidAtMs: Infinity };
  const known = namespacesOf(source, repositoryId).map(
    ({ storageKey, configuredKey }) => ({
      said: byTeam.get(storageKey),
      configuredKey,
    }),
  );
  const aliases = mergeAliases(...known.map(({ said }) => said?.aliases));
  return {
    prefixes: [
      ...new Set(
        known.flatMap(({ said, configuredKey }) => [
          ...(configuredKey === undefined ? [] : [configuredKey]),
          ...(said?.prefixes ?? []),
        ]),
      ),
    ],
    saidAtMs: Math.min(...known.map(({ said }) => said?.saidAtMs ?? -Infinity)),
    partitions: configuredPartitions(source, repositoryId),
    ...(aliases ? { aliases } : {}),
  };
}

export function createAwaitedIssues(
  storage: Pick<RecoveredHubStorage, "mergesAwaitingIssue">,
  nowMs: () => number,
  onWaiting: (workId: string, refused: RefusedCommand) => void,
  teamKeys: Map<string, TrackerKeys>,
) {
  const asked = new Map<string, Asked>();
  const trackerKeys = (source: IssueSource, repositoryId: string) =>
    trackerKeysFor(source, repositoryId, teamKeys);

  /** Ask one tracker namespace for the issue with this key and read it. */
  async function readFrom(
    { tracker, teamId, configuredKey, storageKey }: TrackerNamespace,
    { refresher }: IssueSource,
    key: string,
    signal: AbortSignal,
  ): Promise<void> {
    const { prefix, number } = keyParts(key);
    const earlier = teamKeys.get(storageKey);
    const knownPrefix =
      configuredKey === prefix || (earlier?.prefixes.includes(prefix) ?? false);
    const saidAtMs = nowMs();
    const found = await tracker.issueNumbered?.(
      teamId,
      Number(number),
      signal,
      prefix,
      knownPrefix,
    );
    if (!found) return;
    const prefixes = [
      ...new Set([
        ...(earlier?.prefixes ?? []),
        ...(configuredKey === undefined ? [] : [configuredKey]),
        found.teamKey,
        ...(found.matchedPrefix === undefined ? [] : [found.matchedPrefix]),
      ]),
    ];
    const partition = trackerPartition(tracker.organizationId);
    const target =
      found.itemId === undefined
        ? undefined
        : issueTarget(teamId, found.itemId);
    const aliases =
      target !== undefined &&
      prefixes.includes(prefix) &&
      prefix !== found.teamKey
        ? mergeAliases(earlier?.aliases, {
            [key]: [{ partition, item: target }],
          })
        : earlier?.aliases;
    teamKeys.set(storageKey, {
      prefixes,
      saidAtMs,
      ...(aliases ? { aliases } : {}),
    });
    if (!prefixes.includes(prefix) || target === undefined) return;
    await refresher.refresh({ partition, target }, signal);
  }

  /** Ask every namespace that can have the issue. One that named its keys after
   * the merge, and not this one, cannot. */
  async function readIssue(
    source: IssueSource,
    repositoryId: string,
    { key, mergedAtMs }: AwaitingMerge,
    signal: AbortSignal,
  ): Promise<void> {
    const { prefix } = keyParts(key);
    for (const namespace of namespacesOf(source, repositoryId)) {
      const said = teamKeys.get(namespace.storageKey);
      if (
        !said ||
        said.prefixes.includes(prefix) ||
        namespace.configuredKey === prefix ||
        (mergedAtMs ?? 0) > said.saidAtMs
      )
        await readFrom(namespace, source, key, signal);
    }
  }

  /** Ask for the issue of one merge, unless that was done a short while ago. */
  async function ask(
    workId: string,
    key: string,
    read: () => Promise<void>,
  ): Promise<void> {
    const last = asked.get(workId);
    const { times, againAtMs, told } =
      last?.key === key ? last : { times: 0, againAtMs: 0, told: false };
    if (againAtMs > nowMs()) return;
    await read();
    asked.set(workId, {
      key,
      times: times + 1,
      againAtMs: nowMs() + Math.min(LONGEST_MS, FIRST_MS * 2 ** times),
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
    for (const merge of found) {
      if (signal.aborted) return;
      await ask(`${prefix}${merge.number}`, merge.key, () =>
        readIssue(source, repositoryId, merge, signal),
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
