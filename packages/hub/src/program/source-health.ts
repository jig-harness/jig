// Scope: what Health says about the sources this Hub reads: the calls it holds
// back, and the sources with facts it still owes itself. A breaker key stands
// for one credential, so it belongs to the repositories that are read with it,
// and a viewer of none of them is told nothing about it.
import type { ViewerHealthSummary } from "@jig/protocol/contract";
import { sourceKindOf } from "@jig/protocol/source-kind";
import type { BreakerRecord } from "../core/breaker.ts";
import type { BreakerRegistry } from "../core/breaker-registry.ts";
import { type ConfiguredSource, mappedRepositories } from "../intake/index.ts";
import { projectHolds } from "../core/health-holds.ts";
import { HubStorageError, type RecoveredHubStorage } from "../storage/index.ts";
import type { GappedSource } from "../storage/source-gaps.ts";
import { ownerKey } from "./source-owners.ts";
import {
  GITHUB_FORGE,
  namespaceMapping,
  type SourcesConfig,
} from "./sources-config.ts";
import {
  type StoppedProject,
  stoppedProjectCards,
} from "./stopped-projects.ts";
import { inspectTokenRenewals } from "./token-renewal-health.ts";

/** Sources that a health summary may name, as the contract allows. */
const MAX_SOURCES = 64;

export type SourceHealth = Required<
  Pick<ViewerHealthSummary, "hubCircuitBreakers" | "degradedSources">
> &
  Pick<ViewerHealthSummary, "tokenRenewals" | "sourceReads">;

export interface SourceHealthOptions {
  readonly config: SourcesConfig;
  readonly registry: BreakerRegistry;
  readonly storage: Pick<
    RecoveredHubStorage,
    "breakerRecord" | "everScanned" | "gappedSources"
  >;
  /** The keys that one owner's requests take, before the owner's name. */
  readonly perOwner: readonly string[];
  /** The key that every request to each tracker takes. */
  readonly linear: string;
  readonly jira?: string;
  readonly legacyKeys?: ReadonlyMap<string, string>;
  readonly sources: readonly ConfiguredSource[];
  /** The sources that are not read now. They leave no gap of their own. */
  readonly short: () => readonly ConfiguredSource[];
  readonly nowMs?: () => number;
  /** Since when GitHub refuses an owner's token, if it does now. */
  readonly refusedSince?: (ownerId: string) => number | undefined;
  /** Whether the reads of these repositories' sources work, and how old they
   * are. */
  readonly reads?: (
    seen: ReadonlySet<string>,
  ) => NonNullable<ViewerHealthSummary["sourceReads"]>;
  /** The sign-ins at a source that need a person. */
  readonly signIns?: () => NonNullable<ViewerHealthSummary["sourceReads"]>;
  /** The Jira projects that wait for the operator. */
  readonly stopped?: () => readonly StoppedProject[];
}

export function sourceHealth({
  config,
  registry,
  storage,
  perOwner,
  linear,
  jira,
  legacyKeys,
  sources,
  short,
  nowMs = () => Temporal.Now.instant().epochMilliseconds,
  refusedSince,
  reads,
  signIns,
  stopped = () => [],
}: SourceHealthOptions) {
  const repositories = config.github?.repositories ?? [];

  /** The repositories whose reads stop while this key is held. */
  function readWith(key: string): readonly string[] {
    if (key === jira)
      return (config.jira?.projects ?? []).map(
        ({ repositoryId }) => repositoryId,
      );
    if (key === linear)
      return Object.values(config.linear?.teamRepositories ?? {}).flatMap(
        mappedRepositories,
      );
    const bases = perOwner.filter(
      (base) => key === base || key.startsWith(`${base}.`),
    );
    return repositories
      .filter(
        ({ ownerId }) =>
          bases.length === 0 ||
          bases.some((base) => ownerKey(config, base, ownerId) === key),
      )
      .map(({ repositoryId }) => repositoryId);
  }

  /** The holds that stop a read of one of these repositories. */
  function holds(
    seen: ReadonlySet<string>,
  ): SourceHealth["hubCircuitBreakers"] {
    const records: BreakerRecord[] = [];
    let readable = true;
    for (const { key, destination } of registry.list()) {
      if (!readWith(key).some((id) => seen.has(id))) continue;
      try {
        const legacyKey = legacyKeys?.get(key);
        const record = storage.breakerRecord(
          legacyKey === undefined
            ? { key, destination }
            : { key, destination, legacyKey },
        );
        if (record) records.push(record);
      } catch (error) {
        if (!(error instanceof HubStorageError)) throw error;
        readable = false;
      }
    }
    const { complete, holds } = projectHolds(registry, records, () => true);
    return { complete: complete && readable, holds };
  }

  /** The sources whose facts are missing or old, by the names people use. */
  function degraded(seen: ReadonlySet<string>): string[] {
    const unread = new Set(short());
    const never = sources.filter(
      (source) =>
        unread.has(source) ||
        !source.scans.every(({ partition, scope }) =>
          storage.everScanned(partition, scope),
        ),
    );
    const activeTrackers = new Set(
      sources.flatMap(({ subject }) =>
        subject.kind === "tracker" ? [subject.trackerInstanceId] : [],
      ),
    );
    // Nothing reads a removed Jira site or project any more, so its gaps would
    // stay for ever. A Linear team can be read without a repository of its own.
    const isStillRead = (entry: GappedSource): boolean =>
      entry.source === "forge" ||
      sourceKindOf(entry.trackerInstanceId) !== "jira" ||
      (activeTrackers.has(entry.trackerInstanceId) &&
        (entry.namespace === null ||
          namespaceMapping(config, entry.namespace, "jira") !== undefined));
    const names = never
      .map(
        ({ subject }): GappedSource =>
          subject.kind === "repository"
            ? {
                source: "forge",
                trackerInstanceId: null,
                repositoryId: subject.repoId,
                namespace: null,
              }
            : {
                source: "tracker",
                trackerInstanceId: subject.trackerInstanceId,
                repositoryId: null,
                namespace: subject.trackerNamespace,
              },
      )
      .concat(storage.gappedSources(GITHUB_FORGE).filter(isStillRead))
      .flatMap((entry) => {
        const { repositoryId, namespace } = entry;
        const tracker =
          entry.source === "forge"
            ? null
            : sourceKindOf(entry.trackerInstanceId);
        // An issue that was never read may belong to any repository of its team.
        const ids = repositoryId
          ? [repositoryId]
          : tracker === null
            ? []
            : mappedRepositories(
                namespaceMapping(config, namespace ?? "", tracker),
              );
        return repositories
          .filter((known) => ids.includes(known.repositoryId))
          .filter((known) => seen.has(known.repositoryId))
          .map(({ owner, name }) =>
            tracker === null
              ? `${owner}/${name}`
              : `${tracker}:${owner}/${name}`,
          );
      });
    return [...new Set(names)]
      .sort((a, b) => a.localeCompare(b))
      .slice(0, MAX_SOURCES);
  }

  /** Per-owner GitHub token renewal health for the viewer's repositories. */
  function renewals(
    seen: ReadonlySet<string>,
  ): ViewerHealthSummary["tokenRenewals"] {
    const visible = inspectTokenRenewals(
      config,
      nowMs(),
      undefined,
      refusedSince,
    )
      .filter(({ repositoryIds }) => repositoryIds.some((id) => seen.has(id)))
      .slice(0, MAX_SOURCES)
      .map(({ ownerId, owner, state, checkedAtMs, endsAtMs, reason }) => ({
        ownerId,
        owner,
        state,
        checkedAtMs,
        endsAtMs,
        reason,
      }));
    return visible.length > 0 ? visible : undefined;
  }

  return (repositoryIds: readonly string[]): SourceHealth => {
    const seen = new Set(repositoryIds);
    const tokenRenewals = renewals(seen);
    // A sign-in reads for no repository in particular, so whoever sees one hears.
    const sourceReads = [
      ...(seen.size > 0 ? (signIns?.() ?? []) : []),
      ...stoppedProjectCards(stopped(), seen),
      ...(reads?.(seen) ?? []),
    ].slice(0, MAX_SOURCES);
    return {
      hubCircuitBreakers: holds(seen),
      degradedSources: degraded(seen),
      ...(tokenRenewals ? { tokenRenewals } : {}),
      ...(sourceReads.length > 0 ? { sourceReads } : {}),
    };
  };
}
