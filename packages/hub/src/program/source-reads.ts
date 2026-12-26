// Scope: what Health says of the reads of each configured source: whether they
// work, how old they are, and how long its deliveries took to have an effect.
// It follows the configured sources, so a new kind of tracker needs nothing
// here.
import type { ViewerHealthSummary } from "@jig/protocol/contract";
import { type SourceKind, sourceKindOf } from "@jig/protocol/source-kind";
import { type ConfiguredSource, scopeNamespace } from "../intake/index.ts";
import {
  HubStorageError,
  type RecoveredHubStorage,
  trackerPartition,
} from "../storage/index.ts";
import { canonicalJson } from "../storage/records.ts";
import type { SourceRefusals } from "./credential-refusals.ts";
import { type DeliveryTimes, itemsKey } from "./delivery-times.ts";
import type { SourcesConfig } from "./sources-config.ts";
import { REFUSED_TOKEN_REASON } from "./token-renewal-health.ts";
import { refusedKeyReason } from "./tracker-credentials.ts";

type SourceRead = NonNullable<ViewerHealthSummary["sourceReads"]>[number];
type State = SourceRead["state"];

/** Entries that a health summary may hold, as the contract allows. */
const MAX_ENTRIES = 64;
const MINUTE_MS = 60_000;
/** The worst first. */
const STATES: readonly State[] = ["refused", "failing", "waiting", "ok"];
const UNMAPPED = "no-repository";
const FAILING =
  "The last check or listing of this source did not come through. The Hub tries again by itself.";
const unreadableReason = (count: number) =>
  `${count} ${count === 1 ? "issue" : "issues"} could not be read. The Hub tries again by itself.`;

export interface SourceReadsOptions {
  readonly config: Pick<SourcesConfig, "github">;
  readonly sources: readonly ConfiguredSource[];
  readonly storage: Pick<RecoveredHubStorage, "lastScannedAtMs"> & {
    readonly unreadIssues?: RecoveredHubStorage["unreadIssues"];
  };
  readonly refusals: SourceRefusals;
  /** The sources that are not read now. */
  readonly short: () => readonly ConfiguredSource[];
  /** When a source's listings last came through since the start. */
  readonly readAt: (source: ConfiguredSource) => number | undefined;
  readonly deliveries: {
    lastHour(keys: Iterable<string>): DeliveryTimes | undefined;
  };
  readonly nowMs: () => number;
}

/** The sources of one kind whose items go to one repository, or those of a
 * tracker that go to none. Every viewer may see that those are read, but not
 * how much happens in them. */
interface Group {
  readonly kind: SourceKind;
  readonly repositoryId: string | null;
  readonly name: string;
  readonly sources: ConfiguredSource[];
}

const kindOf = ({ subject }: ConfiguredSource): SourceKind =>
  sourceKindOf(
    subject.kind === "repository" ? subject.forgeId : subject.trackerInstanceId,
  );

const repositoriesOf = ({
  subject,
  targetRepositories,
}: ConfiguredSource): readonly (string | null)[] =>
  subject.kind === "repository"
    ? [subject.repoId]
    : (targetRepositories?.map(({ repoId }) => repoId) ?? [null]);

/** Whether everything these sources read goes to a repository in `seen`. Only
 * then may their deliveries be counted: a team can go to several repositories,
 * or to none, and its count would tell of work the viewer may not see. */
const seesAll = ({ sources }: Group, seen: ReadonlySet<string>) =>
  sources.flatMap(repositoriesOf).every((id) => id !== null && seen.has(id));

const issueScopeKey = ({ subject }: ConfiguredSource) =>
  subject.kind === "repository"
    ? canonicalJson([trackerPartition(subject.forgeId), subject.repoId])
    : canonicalJson([
        trackerPartition(subject.trackerInstanceId),
        subject.trackerNamespace,
      ]);

function groupsOf(
  config: SourceReadsOptions["config"],
  sources: readonly ConfiguredSource[],
): readonly Group[] {
  const names = new Map<string | null, string>(
    config.github?.repositories.map(({ repositoryId, owner, name }) => [
      repositoryId,
      `${owner}/${name}`,
    ]),
  );
  names.set(null, UNMAPPED);
  const groups = new Map<string, Group>();
  for (const source of sources)
    for (const repositoryId of repositoriesOf(source)) {
      const name = names.get(repositoryId);
      if (name === undefined) continue;
      const kind = kindOf(source);
      const key = JSON.stringify([kind, repositoryId]);
      const group = groups.get(key) ?? {
        kind,
        repositoryId,
        name,
        sources: [],
      };
      group.sources.push(source);
      groups.set(key, group);
    }
  return [...groups.values()];
}

export function createSourceReads({
  config,
  sources,
  storage,
  refusals,
  short,
  readAt,
  deliveries,
  nowMs,
}: SourceReadsOptions) {
  const groups = groupsOf(config, sources);
  const hasJira = groups.some(({ kind }) => kind === "jira");
  /** The last scans that storage knows, with the time each one ended. Asked for
   * once, so an age that rests on them stands still. */
  const earlier = new Map<ConfiguredSource, number | null>();

  function scannedAt(source: ConfiguredSource): number | null {
    const known = earlier.get(source);
    if (known !== undefined) return known;
    const times = source.scans.map(({ partition, scope }) =>
      storage.lastScannedAtMs(partition, scope),
    );
    const ended = times.filter((time) => time !== undefined);
    const at =
      ended.length > 0 && ended.length === times.length
        ? Math.min(...ended)
        : null;
    earlier.set(source, at);
    return at;
  }

  const readAtMs = (source: ConfiguredSource) =>
    readAt(source) ?? scannedAt(source);

  function stateOf(
    source: ConfiguredSource,
    unread: ReadonlySet<ConfiguredSource>,
  ): State {
    const { subject } = source;
    const refusedSince =
      subject.kind === "repository"
        ? refusals.githubSince(subject.ownerId)
        : refusals.trackerSince(kindOf(source));
    if (refusedSince !== undefined) return "refused";
    if (unread.has(source)) return "failing";
    return readAtMs(source) === null ? "waiting" : "ok";
  }

  function reasonOf(
    state: State,
    kind: SourceKind,
    unreadable: number,
  ): string | null {
    if (state === "refused")
      return kind === "github" ? REFUSED_TOKEN_REASON : refusedKeyReason(kind);
    if (state === "failing") return FAILING;
    return kind === "jira" && state === "ok" && unreadable > 0
      ? unreadableReason(unreadable)
      : null;
  }

  function unreadByGroup(): readonly number[] {
    if (!hasJira) return [];
    let counts: ReadonlyMap<string, number> = new Map();
    try {
      counts = storage.unreadIssues?.() ?? counts;
    } catch (error) {
      if (!(error instanceof HubStorageError)) throw error;
    }
    return groups.map(({ kind, sources: read }) => {
      if (kind !== "jira") return 0;
      let total = 0;
      for (const key of new Set(read.map(issueScopeKey)))
        total += counts.get(key) ?? 0;
      return total;
    });
  }

  function entryOf(
    { kind, name, sources: read }: Group,
    state: State,
    unreadable: number,
  ): SourceRead {
    const times = read.map(readAtMs);
    const known = times.filter((time) => time !== null);
    const took = deliveries.lastHour(
      read.flatMap(({ scans }) =>
        scans.map(({ partition, scope }) =>
          itemsKey(partition, scopeNamespace(scope)),
        ),
      ),
    );
    return {
      source: kind,
      name,
      state,
      readAtMs: known.length === times.length ? Math.min(...known) : null,
      reason: reasonOf(state, kind, unreadable),
      ...(took ? { deliveries: took } : {}),
    };
  }

  /** Health is asked for often and sent again when it changed. The ages and the
   * delivery times move with every read, so they are renewed once a minute, or
   * with a state. */
  let kept:
    | { readonly key: string; readonly entries: readonly SourceRead[] }
    | undefined;

  function current(): readonly SourceRead[] {
    const unread = new Set(short());
    const states = groups.map(({ sources: read }) => {
      const found = new Set(read.map((source) => stateOf(source, unread)));
      return STATES.find((state) => found.has(state)) ?? "waiting";
    });
    const unreadable = unreadByGroup();
    const key = JSON.stringify([
      Math.floor(nowMs() / MINUTE_MS),
      states,
      unreadable,
    ]);
    if (kept?.key !== key)
      kept = {
        key,
        entries: groups.map((group, index) =>
          entryOf(group, states[index] ?? "waiting", unreadable[index] ?? 0),
        ),
      };
    return kept.entries;
  }

  /** The sources whose items go to one of these repositories, worst first, with
   * their deliveries for a viewer who sees all that they read. */
  return (seen: ReadonlySet<string>): SourceRead[] => {
    if (seen.size === 0) return [];
    const entries = current();
    return groups
      .flatMap((group, index) => {
        const entry = entries[index];
        const { repositoryId } = group;
        if (!entry || (repositoryId !== null && !seen.has(repositoryId)))
          return [];
        if (seesAll(group, seen)) return [entry];
        const { deliveries: _hidden, ...rest } = entry;
        return [
          entry.state === "ok" || entry.state === "waiting"
            ? { ...rest, reason: null }
            : rest,
        ];
      })
      .sort(
        (a, b) =>
          STATES.indexOf(a.state) - STATES.indexOf(b.state) ||
          a.name.localeCompare(b.name) ||
          a.source.localeCompare(b.source),
      )
      .slice(0, MAX_ENTRIES);
  };
}
