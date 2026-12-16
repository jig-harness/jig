import type {
  ActivityInterval,
  RoundEvidence,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import {
  comparePriority,
  observationMs,
  type RelayWorkItem,
} from "./relay-model.ts";

export type WorkSort = "priority" | "rounds" | "stall" | "dispatch";

export const WORK_SORTS: Record<WorkSort, string> = {
  priority: "Priority first",
  rounds: "Most rounds",
  stall: "Longest stall",
  dispatch: "Dispatch order",
};

export function isWorkSort(value: string): value is WorkSort {
  return Object.hasOwn(WORK_SORTS, value);
}

interface WorkFilters {
  query: string;
  repo: string;
  sort: WorkSort;
}

export function roundCount(item: RelayWorkItem): number | null {
  const known = Math.max(
    0,
    item.session?.round ?? 0,
    ...(item.workEvidence?.rounds ?? []).map((r) => r.round),
    ...(item.session?.samples ?? []).map((s) => s.round),
  );
  return known > 0 ? known : null;
}

/** Match every term against the human-facing identities and state. */
export function visibleWork(
  items: RelayWorkItem[],
  { query, repo, sort }: WorkFilters,
  nowMs: number,
): RelayWorkItem[] {
  const terms = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  const rows = items.filter((item) => {
    if (repo && item.repo !== repo) return false;
    const words = [
      item.repo,
      item.title,
      item.issueKey,
      item.target,
      item.state,
      item.hostName,
      item.prNumber === null ? null : `PR #${item.prNumber}`,
    ]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => words.includes(term));
  });
  if (sort === "dispatch") {
    // Queued rows retain the dispatcher's order within the snapshot.
    return rows.sort(
      (a, b) => Number(b.source === "queue") - Number(a.source === "queue"),
    );
  }
  const value = (item: RelayWorkItem) =>
    sort === "rounds"
      ? roundCount(item)
      : sort === "stall"
        ? stalledDuration(item, nowMs)
        : null;
  return rows.sort(
    (a, b) =>
      (value(b) ?? -1) - (value(a) ?? -1) ||
      comparePriority(a.priority, b.priority) ||
      a.repo.localeCompare(b.repo, "en") ||
      a.target.localeCompare(b.target, "en", { numeric: true }) ||
      (a.hostName ?? "").localeCompare(b.hostName ?? "", "en"),
  );
}

/** Keep matching Work rows in the local Merge order without reshuffling other work. */
export function prioritizeMergeWork(
  rows: readonly RelayWorkItem[],
  mergeOrder: readonly string[],
): RelayWorkItem[] {
  const positions = new Map(mergeOrder.map((key, index) => [key, index]));
  const keyOf = (item: RelayWorkItem) =>
    item.prNumber === null
      ? null
      : `${item.repo.toLowerCase()}#${item.prNumber}`;
  return [...rows].sort((a, b) => {
    const left = keyOf(a);
    const right = keyOf(b);
    if (left === null || right === null) return 0;
    const leftPosition = positions.get(left);
    const rightPosition = positions.get(right);
    if (leftPosition === undefined || rightPosition === undefined) return 0;
    return leftPosition - rightPosition;
  });
}

/** Only explicit stall observations enter the stall sort. */
function stalledDuration(item: RelayWorkItem, nowMs: number): number | null {
  const since = observationMs(item.stalledSince);
  if (since !== null) return Math.max(0, nowMs - since);
  const durations = (item.workEvidence?.intervals ?? [])
    .filter((i) => i.kind === "stalled")
    .map((i) => intervalDuration(i, nowMs))
    .filter((v) => v !== null);
  return durations.length > 0 ? Math.max(...durations) : null;
}

export function intervalDuration(
  i: ActivityInterval,
  nowMs: number,
): number | null {
  if (i.durationMs !== null) return i.durationMs;
  const from = observationMs(i.from);
  return i.to === null && from !== null ? Math.max(0, nowMs - from) : null;
}

const ROUND_WINDOW = 100;

/** Fill internal gaps in the retained window and keep any older thread samples readable. */
export function workRounds(item: RelayWorkItem): RoundEvidence[] {
  const last = roundCount(item);
  if (last === null) return [];
  const evidence = new Map(item.workEvidence?.rounds.map((r) => [r.round, r]));
  const samples = new Map<
    number,
    NonNullable<RelayWorkItem["session"]>["samples"][number]
  >();
  for (const sample of item.session?.samples ?? [])
    if (!samples.has(sample.round)) samples.set(sample.round, sample);
  const first = Math.max(1, last - ROUND_WINDOW + 1);
  return Array.from({ length: last - first + 1 }, (_, index) => {
    const round = first + index;
    const recorded = evidence.get(round);
    if (recorded) return recorded;
    const sample = samples.get(round);
    return {
      round,
      head: null,
      newComments: null,
      unresolvedThreads: sample?.threads ?? null,
      observedAt: sample?.at ?? null,
      buildFailed: null,
      hasConflict: null,
    };
  });
}
