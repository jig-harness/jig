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
import type { AwaitedResult } from "../storage/awaited-record.ts";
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
  readonly result: AwaitedResult;
  /** Whether the storage has this result. */
  readonly noted: boolean;
}

interface TrackerNamespace {
  readonly tracker: TrackerIssueSource;
  readonly teamId: string;
  /** Only a Jira project has one. Jira finds an issue by any key it ever had,
   * so it answers for whole keys; Linear answers for the team's own key. */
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
    ...(known.some(({ configuredKey }) => configuredKey !== undefined)
      ? { everyKey: true as const }
      : {}),
    ...(aliases ? { aliases } : {}),
  };
}

export function createAwaitedIssues(
  storage: Pick<
    RecoveredHubStorage,
    | "mergesAwaitingIssue"
    | "issuesOnceKeyed"
    | "recordAwaitedIssue"
    | "endAwaitedIssues"
  >,
  nowMs: () => number,
  onWaiting: (workId: string, refused: RefusedCommand) => void,
  teamKeys: Map<string, TrackerKeys>,
) {
  const asked = new Map<string, Asked>();
  const trackerKeys = (source: IssueSource, repositoryId: string) =>
    trackerKeysFor(source, repositoryId, teamKeys);

  /** Ask one tracker namespace for the issue with this key and read it. What
   * Jira answers for the whole key says which issue it is. Without that, only
   * the one issue that a trusted read once showed under the key can be it, and
   * only if a fresh read of its ID still finds it in the project. When these
   * two differ, a person decides. */
  async function readFrom(
    { tracker, teamId, configuredKey, storageKey }: TrackerNamespace,
    { refresher }: IssueSource,
    key: string,
    signal: AbortSignal,
  ): Promise<AwaitedResult | undefined> {
    const { prefix, number } = keyParts(key);
    const saidAtMs = nowMs();
    const found = await tracker.issueNumbered?.(
      teamId,
      Number(number),
      signal,
      prefix,
    );
    if (!found) return "unanswered";
    const partition = trackerPartition(tracker.organizationId);
    const earlier = teamKeys.get(storageKey);
    const remember = (target?: string) => {
      const aliases = mergeAliases(
        earlier?.aliases,
        target === undefined
          ? undefined
          : { [key]: [{ partition, item: target }] },
      );
      const prefixes = [
        ...new Set([
          ...(earlier?.prefixes ?? []),
          found.teamKey,
          ...(target === undefined ? [] : [prefix]),
        ]),
      ];
      teamKeys.set(storageKey, {
        prefixes,
        saidAtMs,
        ...(aliases ? { aliases } : {}),
      });
      return prefixes;
    };
    const refresh = async (target: string) =>
      (await refresher.refresh({ partition, target }, signal)).kind ===
      "refreshed";
    const answered =
      found.itemId === undefined
        ? undefined
        : issueTarget(teamId, found.itemId);
    if (configuredKey === undefined) {
      if (remember().includes(prefix) && answered !== undefined)
        await refresh(answered);
      return "absent";
    }
    remember();
    const linked = storage.issuesOnceKeyed(partition, teamId, key);
    const target = answered ?? linked[0];
    if (target === undefined) return "absent";
    if (linked.some((item) => item !== target)) return "unconfirmed";
    if (!(await refresh(target)))
      return answered === undefined ? "unconfirmed" : "unanswered";
    remember(target);
    return undefined;
  }

  /** Ask every namespace that can have the issue. A Linear team that named its
   * keys after the merge, and not this one, cannot. Says what kept Jira's
   * issue from being read. */
  async function readIssue(
    source: IssueSource,
    repositoryId: string,
    { key, mergedAtMs }: AwaitingMerge,
    signal: AbortSignal,
  ): Promise<AwaitedResult> {
    const { prefix } = keyParts(key);
    const results: (AwaitedResult | undefined)[] = [];
    for (const namespace of namespacesOf(source, repositoryId)) {
      const said = teamKeys.get(namespace.storageKey);
      if (
        !said ||
        said.prefixes.includes(prefix) ||
        namespace.configuredKey !== undefined ||
        (mergedAtMs ?? 0) > said.saidAtMs
      ) {
        const result = await readFrom(namespace, source, key, signal);
        if (namespace.configuredKey !== undefined) results.push(result);
      }
    }
    if (results.includes(undefined)) return "elsewhere";
    return (
      (["unanswered", "unconfirmed"] as const).find((one) =>
        results.includes(one),
      ) ?? "absent"
    );
  }

  /** Ask for the issue of one merge, unless that was done a short while ago. */
  async function ask(
    workId: string,
    key: string,
    read: () => Promise<AwaitedResult>,
  ): Promise<void> {
    const last = asked.get(workId);
    const { times, againAtMs, told } =
      last?.key === key ? last : { times: 0, againAtMs: 0, told: false };
    if (againAtMs > nowMs()) return;
    const result = await read();
    asked.set(workId, {
      key,
      times: times + 1,
      againAtMs: nowMs() + Math.min(LONGEST_MS, FIRST_MS * 2 ** times),
      told,
      result,
      noted: false,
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

  /** Keep what the last question brought, for Work and for a person. */
  async function note(
    workId: string,
    forgeId: string,
    repositoryId: string,
    number: number,
  ): Promise<void> {
    const entry = asked.get(workId);
    if (!entry || entry.noted) return;
    const { key, result, againAtMs } = entry;
    const { ok } = await storage.recordAwaitedIssue(
      forgeId,
      repositoryId,
      number,
      { key, result, againAtMs },
    );
    if (ok) asked.set(workId, { ...entry, noted: true });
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
    const { everyKey } = trackerKeys(source, repositoryId);
    if (everyKey) await storage.endAwaitedIssues(forgeId, repositoryId);
    const found = waiting();
    if (!found.length) return forget(prefix);
    for (const merge of found) {
      if (signal.aborted) return;
      await ask(`${prefix}${merge.number}`, merge.key, () =>
        readIssue(source, repositoryId, merge, signal),
      );
    }
    if (signal.aborted) return;
    const still = waiting();
    const left = new Map(
      still.map(({ number, key }) => [`${prefix}${number}`, key]),
    );
    forget(prefix, left);
    for (const { number, key } of still) {
      const workId = `${prefix}${number}`;
      tell(workId, key);
      if (everyKey) await note(workId, forgeId, repositoryId, number);
    }
  }

  return { settle, trackerKeys };
}
