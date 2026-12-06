/** A repository pause inferred from independent pickups that failed the same check. */
import {
  isGateFailure,
  type GateFailure,
} from "../../shared/closing-report.ts";
import { attempt } from "../../shared/outcome.ts";
import { isRecord } from "../../shared/guards.ts";
import { parseMs } from "../../shared/time.ts";
import type { ReadRecord } from "./launches.ts";
import { pickupNotice } from "./notices.ts";
import { pickupReads } from "./pickup-reads.ts";
import { overlapOf, patienceKey } from "./overlap-config.ts";
import type { Action, DispatchSection } from "./types.ts";

interface FailureRun {
  id: string;
  item: string;
  at: number;
}

interface RedBaseReading {
  head?: string;
  clusters: RedBase[];
  problem?: string;
}

export interface RedBase extends GateFailure {
  runs: FailureRun[];
}

export function gateFailure(row: ReadRecord): GateFailure | undefined {
  const report = row.report?.report;
  if (
    row.record.action !== "pickup" ||
    row.state.kind !== "ended" ||
    row.result !== "failed" ||
    report?.cause !== "gates-failed" ||
    !isGateFailure(report.gate_failure)
  )
    return undefined;
  return report.gate_failure;
}

const keyOf = ({ base, check }: GateFailure) => `${base}:${check}`;

function failureRun(
  row: ReadRecord,
): { failure: GateFailure; run: FailureRun } | null {
  if (row.state.kind !== "ended" || row.record.item === null) return null;
  const failure = gateFailure(row);
  const at = parseMs(row.state.exit.at);
  if (failure === undefined || !Number.isFinite(at)) return null;
  return { failure, run: { id: row.record.id, item: row.record.item, at } };
}

/** The first window with enough distinct items, plus the later runs on the same check. */
function clusteredRuns(
  runs: FailureRun[],
  threshold: number,
  window: number,
): FailureRun[] {
  const counts = new Map<string, number>();
  let start = 0;
  for (const run of runs) {
    counts.set(run.item, (counts.get(run.item) ?? 0) + 1);
    for (
      let oldest = runs[start];
      oldest !== undefined && run.at - oldest.at > window;
      oldest = runs[++start]
    ) {
      const { item } = oldest;
      const count = (counts.get(item) ?? 0) - 1;
      if (count === 0) counts.delete(item);
      else counts.set(item, count);
    }
    if (counts.size >= threshold) return runs.slice(start);
  }
  return [];
}

/** One cluster per base and check. Established clusters outlive their detection window. */
export function redBases(
  slug: string,
  launches: readonly ReadRecord[],
  section: Pick<DispatchSection, "redBaseFailures" | "redBaseWindowMs">,
  prior: readonly RedBase[] = [],
): RedBase[] {
  const established = new Set(prior.map(keyOf));
  const groups = new Map(
    prior.map((group) => [
      keyOf(group),
      { ...group, runs: new Map(group.runs.map((run) => [run.id, run])) },
    ]),
  );
  for (const row of launches) {
    if (row.record.repo !== slug) continue;
    const evidence = failureRun(row);
    if (evidence === null) continue;
    const { failure, run } = evidence;
    const key = keyOf(failure);
    const group = groups.get(key) ?? {
      ...failure,
      runs: new Map<string, FailureRun>(),
    };
    group.runs.set(run.id, run);
    groups.set(key, group);
  }
  const threshold = section.redBaseFailures ?? 3;
  const window = section.redBaseWindowMs ?? 60 * 60_000;
  return [...groups].flatMap(([key, group]) => {
    const ordered = [...group.runs.values()].sort((a, b) => a.at - b.at);
    const runs = established.has(key)
      ? ordered
      : clusteredRuns(ordered, threshold, window);
    return runs.length === 0
      ? []
      : [{ base: group.base, check: group.check, runs }];
  });
}

/** With an unread base, keep the pause until a different head is observed. */
export function activeRedBase(
  groups: readonly RedBase[],
  head: string | undefined,
  acknowledged: string | undefined,
): RedBase | undefined {
  return groups
    .filter(
      (group) =>
        group.base !== acknowledged &&
        (head === undefined || group.base === head),
    )
    .sort((a, b) => (b.runs[0]?.at ?? 0) - (a.runs[0]?.at ?? 0))[0];
}

export function redBaseNeed(
  slug: string,
  group: RedBase | undefined,
  problem?: string,
): Action {
  if (group === undefined) {
    const reason = `pickups paused while red-base state cannot be verified: ${problem}`;
    return {
      stage: "notify",
      target: "base branch",
      record: "runtime",
      cause: "red-base",
      reason,
      evidence: { stage: "pickup" },
      notice: pickupNotice(slug, "red base unreadable", reason),
    };
  }
  const { base, check } = group;
  const runs = group.runs
    .slice(0, 10)
    .map((run) => run.id)
    .join(", ");
  const failure =
    problem === undefined
      ? ""
      : `. The last saved reading is unavailable: ${problem}`;
  const reason = `pickups paused on red base ${base}: ${check} failed in pickup runs ${runs}${failure}`;
  return {
    stage: "notify",
    target: "base branch",
    record: "runtime",
    cause: "red-base",
    reason,
    evidence: { stage: "pickup", base, check, runs },
    notice: pickupNotice(
      slug,
      `red base ${base}`,
      `${reason}. Fix the base branch or acknowledge this commit with dispatch.red_base_resume_at`,
    ),
  };
}

export function redBaseRecovery(dependency: string | undefined): boolean {
  return dependency?.startsWith("red base ") === true;
}

export function expeditedPickup(
  section: DispatchSection,
  priority: number | undefined,
): boolean {
  return overlapOf(section).expedite.includes(patienceKey(priority));
}

const readingKey = (slug: string) => `red-base:${slug}`;

function isRun(value: unknown): value is FailureRun {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    typeof value.item === "string" &&
    Number.isFinite(value.at)
  );
}

type RedBaseStore = Pick<typeof pickupReads, "read" | "set">;

function isCluster(value: unknown): value is RedBase {
  return (
    isRecord(value) &&
    isGateFailure(value) &&
    Array.isArray(value.runs) &&
    value.runs.length > 0 &&
    value.runs.every(isRun)
  );
}

export function keptRedBases(
  slug: string,
  store: RedBaseStore = pickupReads,
): RedBaseReading | null {
  const read = attempt("unreadable", "the red-base reading", () =>
    store.read<unknown>(readingKey(slug)),
  );
  if (!read.ok) return { clusters: [], problem: read.failure.reason };
  const value = read.value;
  if (value === null) return null;
  if (
    !isRecord(value) ||
    !Array.isArray(value.clusters) ||
    !value.clusters.every(isCluster)
  )
    return {
      clusters: [],
      problem: "the stored red-base reading is malformed",
    };
  return typeof value.head === "string"
    ? { head: value.head, clusters: value.clusters }
    : { clusters: value.clusters };
}

/** Keep an established pause through launch-record collection and failed head reads. */
export function settleRedBases(
  slug: string,
  launches: readonly ReadRecord[],
  section: DispatchSection,
  observedHead: string | undefined,
  apply: boolean,
  store: RedBaseStore = pickupReads,
): RedBaseReading {
  const kept = keptRedBases(slug, store);
  const groups = redBases(slug, launches, section, kept?.clusters);
  if (kept?.problem !== undefined)
    return { clusters: groups, problem: kept.problem };
  if (groups.length === 0) return kept ?? { clusters: [] };
  const known = new Set(kept?.clusters.map((group) => group.base));
  const newlySuspect = groups.some((group) => !known.has(group.base));
  const head = observedHead ?? (newlySuspect ? undefined : kept?.head);
  const live = new Set(launches.map((row) => row.record.id));
  const clusters = groups.filter(
    (group) =>
      (group.base !== section.redBaseResumeAt &&
        (head === undefined || head === group.base)) ||
      group.runs.some((run) => live.has(run.id)),
  );
  const reading = { ...(head === undefined ? {} : { head }), clusters };
  if (apply && JSON.stringify(kept) !== JSON.stringify(reading))
    store.set(readingKey(slug), reading);
  return reading;
}
