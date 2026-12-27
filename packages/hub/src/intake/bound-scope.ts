// Scope: the sources one Hub is configured to read, and the partitions their
// facts need. A source counts as served only once its registry has bound it
// here and its partitions exist, so no write can come before its partition.
import {
  confirmsRepository,
  type TargetRepository,
} from "../core/source-bindings/mode-record.ts";
import type { SourceSubject } from "../core/source-bindings/subjects.ts";
import { subjectKey } from "../core/source-bindings/subjects.ts";
import {
  type Decision,
  type InventoryScope,
  repoPartition,
  trackerPartition,
} from "../storage/index.ts";
import type { ScopeAnswer, SourceScope } from "./scope.ts";

/** One thing to list in full: a partition and what of it. */
export interface ScanTarget {
  readonly partition: string;
  readonly scope: InventoryScope;
}

export interface ConfiguredSource {
  readonly subject: SourceSubject;
  readonly scans: readonly ScanTarget[];
  /** For a mapped tracker namespace, its target repositories. The active
   * binding must name one of them. */
  readonly targetRepositories?: readonly TargetRepository[];
}

/** A repository keeps its pulls in its own partition and its issues in the
 * one its forge has as a tracker. A team keeps its issues in its tracker's. */
export function configuredSource(
  subject: SourceSubject,
  targetRepositories?: readonly TargetRepository[],
): ConfiguredSource {
  if (subject.kind === "tracker")
    return {
      subject,
      scans: [
        {
          partition: trackerPartition(subject.trackerInstanceId),
          scope: { kind: "issues", namespace: subject.trackerNamespace },
        },
      ],
      ...(targetRepositories === undefined ? {} : { targetRepositories }),
    };
  return {
    subject,
    scans: [
      {
        partition: repoPartition(subject.forgeId, subject.repoId),
        scope: { kind: "pulls" },
      },
      {
        partition: trackerPartition(subject.forgeId),
        scope: { kind: "issues", namespace: subject.repoId },
      },
    ],
  };
}

export interface BoundScopeOptions {
  /** What the registries prove. */
  readonly scope: SourceScope;
  readonly sources: readonly ConfiguredSource[];
  readonly storage: {
    addPartition(partition: string): Promise<Decision>;
  };
}

/** Ask a registry only about a configured source. Any other is outside, so a
 * delivery for it costs no request. */
export function createBoundScope({
  scope,
  sources,
  storage,
}: BoundScopeOptions): SourceScope {
  const known = new Map(
    sources.map((source) => [subjectKey(source.subject), source]),
  );
  const added = new Set<string>();

  async function addPartitions(
    scans: readonly ScanTarget[],
  ): Promise<ScopeAnswer | undefined> {
    for (const { partition } of scans) {
      if (added.has(partition)) continue;
      const decision = await storage.addPartition(partition);
      if (!decision.ok) return { kind: "unavailable", cause: decision.code };
      added.add(partition);
    }
    return undefined;
  }

  return {
    async check(subject, priority, signal) {
      const source = known.get(subjectKey(subject));
      if (!source) return { kind: "outside" };
      const answer = await scope.check(subject, priority, signal);
      if (answer.kind !== "served") return answer;
      if (
        source.targetRepositories?.some((target) =>
          confirmsRepository(answer.trackerBinding, target),
        ) === false
      )
        return { kind: "outside" };
      return (await addPartitions(source.scans)) ?? answer;
    },
  };
}
