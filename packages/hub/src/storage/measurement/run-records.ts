// Scope: one issue's runs as measurement records. A run is an attempt whose
// host proved it started, on the issue or on a pull request an attempt of the
// issue opened. Each record joins what the run applied, what it reported, the
// pull it published and how that pull ended. A value the evidence does not
// establish is null and its reason is named under `unknown`, so a measured
// zero never stands in for a missing one. Nothing is estimated without a
// dated price, and a charge that more than one run shares is not divided.
import type { LaunchTarget } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import { type Queries, storedInteger } from "../connection.ts";
import {
  agentRunOf,
  type OpenedPull,
  openedByWork,
  startedRepairRounds,
} from "../publication.ts";
import { settlementOf } from "../pull-settlement.ts";
import { parseStoredJson } from "../records.ts";
import { sourceItemOf } from "../work-id.ts";
import { boundaryReader, type Sight } from "./boundary.ts";
import { readCharges } from "./charge-row.ts";
import { countingReport } from "./delivered.ts";
import { isPurged, purgedSince } from "./erased.ts";
import { horizons } from "./periods.ts";

const RUN_RECORDS_SCHEMA = "jig-run-records/v1";

/** Why a value is null. */
export type Unknown =
  /** The Hub keeps no such fact for this run. */
  | "not-recorded"
  /** The run left no report that counts its tokens. */
  | "not-reported"
  /** The run began before the evidence the Hub keeps. */
  | "beyond-kept"
  /** No run of this issue published a pull request. */
  | "no-pull"
  /** The value belongs to the run that opened the pull request. */
  | "on-opening-run"
  /** The pull request has not merged, as far as the forge said. */
  | "not-settled"
  /** The pull request was closed without a merge. */
  | "closed"
  /** No confirmed charge names this run's work. */
  | "not-confirmed"
  /** Other runs of the same work share its charges. */
  | "unapportioned"
  /** No dated price for the run's streams is available here. */
  | "no-price-source"
  /** The run has not ended. */
  | "running";

/** How a run failed, with the account's limits apart from the work's. */
export type FailureClass =
  | "account"
  | "tracker-limit"
  | "runner"
  | "interrupted"
  | "not-run"
  | "unclassified";

const FAILURES: Readonly<Record<string, FailureClass | null>> = {
  "released:completed": null,
  "released:runner-budget-exhausted": "account",
  "released:tracker-rate-limited": "tracker-limit",
  "released:runner-tool-unavailable": "runner",
  "released:stopped": "interrupted",
  "released:superseded": "interrupted",
  "released:host-shutdown": "interrupted",
  "released:lease-lapsed": "interrupted",
  "released:refused-before-launch": "not-run",
  "released:source-ineligible": "not-run",
};

/** The tokens of one stream that is billed apart. A count nobody stated is null. */
export interface Stream {
  readonly provider: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: number | null;
  readonly reasoningTokens: number | null;
}

export interface Amount {
  readonly amountMicros: number;
  /** An ISO 4217 code. Amounts in two currencies are never added. */
  readonly currency: string;
}

export interface PullLink {
  readonly repo: string;
  readonly number: number;
}

export interface RunRecord {
  readonly workId: string;
  readonly attempt: number;
  readonly kind: string;
  /** The route the launch recorded. */
  readonly applied: {
    readonly runner: string | null;
    readonly supplier: string | null;
    readonly tier: string | null;
    readonly effort: string | null;
    readonly model: string;
  };
  /** The models the run's report named, in order of name. */
  readonly observed: {
    readonly models: readonly string[];
    readonly evidence: "reported" | "mixed" | "none";
  };
  readonly issueType: string | null;
  readonly issueSize: string | null;
  readonly failure: FailureClass | null;
  /** The pull request this run opened or worked on. */
  readonly pull: PullLink | null;
  /** On the run that opened the pull request: whether it was the issue's first. */
  readonly firstAttemptPublished: boolean | null;
  /** On the run that opened the pull request: its verified merge. */
  readonly merge: (PullLink & { readonly mergeSha: string }) | null;
  /** On the run that opened the pull request: the repair runs that started. */
  readonly repairRounds: number | null;
  readonly streams: readonly Stream[] | null;
  readonly cost: {
    readonly confirmed: readonly Amount[] | null;
    readonly estimate: null;
  };
  readonly unknown: Readonly<Partial<Record<string, Unknown>>>;
}

export interface RunRecords {
  readonly schema: typeof RUN_RECORDS_SCHEMA;
  readonly issue: string;
  readonly runs: readonly RunRecord[];
  /** Runs left out because the reader does not see all their repositories. */
  readonly withheld: number;
  /** Confirmed charges of work that several runs share. */
  readonly unassignedCharges: readonly (Amount & { readonly workId: string })[];
}

interface LaunchRow {
  readonly work_id: string;
  readonly attempt_no: bigint;
  readonly terminal: string | null;
  readonly target_body: string;
  readonly started: bigint;
}

/** The newest started launch of each attempt of these work orders. */
function launches(db: Queries, workIds: readonly string[]) {
  return db.all<LaunchRow>(sql`SELECT e.work_id,e.attempt_no,a.terminal,e.target_body,
    json_extract(e.evidence,'$.startedAtMs') AS started
    FROM effect AS e JOIN attempt AS a USING(p,work_id,attempt_no)
    WHERE e.p='work' AND e.effect_kind='launch'
    AND e.work_id IN (SELECT value FROM json_each(${JSON.stringify(workIds)}))
    AND e.reservation=(SELECT n.reservation FROM effect AS n WHERE n.p=e.p AND n.work_id=e.work_id
      AND n.attempt_no=e.attempt_no AND n.effect_kind='launch' AND json_extract(n.evidence,'$.startedAtMs') IS NOT NULL
      ORDER BY n.consumed_ms DESC,n.reservation DESC LIMIT 1)
    ORDER BY e.work_id,e.attempt_no`);
}

const pullNumber = (pullId: string) => Number(pullId.split(":").at(-1));

function sumByCurrency(amounts: readonly Amount[]): Amount[] {
  const sums = new Map<string, number>();
  for (const { amountMicros, currency } of amounts)
    sums.set(currency, (sums.get(currency) ?? 0) + amountMicros);
  return [...sums.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([currency, amountMicros]) => ({ amountMicros, currency }));
}

interface Scope {
  readonly issue: string;
  readonly openings: readonly OpenedPull[];
  readonly firstAttempt: number | undefined;
  readonly keptFromMs: number;
  readonly runsOf: ReadonlyMap<string, number>;
  readonly charges: ReadonlyMap<string, readonly Amount[]>;
}

type Unknowns = Record<string, Unknown>;

const UNPUBLISHED = {
  firstAttemptPublished: null,
  merge: null,
  repairRounds: null,
};

/** The pull request a run opened, as the issue's run, or worked on. */
function openingOf(row: LaunchRow, attempt: number, scope: Scope) {
  return row.work_id === scope.issue
    ? scope.openings.find((pull) => pull.attempt === attempt)
    : scope.openings.find((pull) => pull.pullId === row.work_id);
}

/** How the pull request ended, as the forge said; a merge is never inferred. */
function mergeOf(
  db: Queries,
  opening: OpenedPull,
  pull: PullLink,
  unknown: Unknowns,
) {
  const ref = sourceItemOf(opening.pullId);
  const settled = ref ? settlementOf(db, ref) : undefined;
  if (settled?.outcome === "merged")
    return { ...pull, mergeSha: settled.mergeSha };
  unknown.merge = settled?.outcome === "closed" ? "closed" : "not-settled";
  return null;
}

/** Where the run's pull request ended, once, on the run that opened it. */
function publication(
  db: Queries,
  row: LaunchRow,
  attempt: number,
  scope: Scope,
  unknown: Unknowns,
) {
  const opening = openingOf(row, attempt, scope);
  const pull = opening
    ? { repo: opening.repoId, number: pullNumber(opening.pullId) }
    : null;
  if (row.work_id !== scope.issue || !opening || !pull) {
    const why = row.work_id === scope.issue ? "no-pull" : "on-opening-run";
    Object.assign(unknown, { merge: why, repairRounds: why });
    return { pull, ...UNPUBLISHED };
  }
  return {
    pull,
    firstAttemptPublished: attempt === scope.firstAttempt,
    merge: mergeOf(db, opening, pull, unknown),
    repairRounds: startedRepairRounds(db, opening.pullId).count,
  };
}

/** Each stream the counting report billed apart, or null without one. */
function streamsOf(
  db: Queries,
  row: LaunchRow,
  attempt: number,
  scope: Scope,
  unknown: Unknowns,
) {
  const counted = countingReport(db, row.work_id, attempt);
  if (counted)
    return counted.lines.map((line) => ({
      provider: line.provider,
      model: line.model,
      inputTokens: line.inputTokens,
      outputTokens: line.outputTokens,
      cacheReadTokens: line.cacheReadTokens,
      cacheWriteTokens: line.cacheWriteTokens,
      reasoningTokens: line.reasoningTokens,
    }));
  const startedAtMs = agentRunOf(db, row.work_id, attempt)?.startedAtMs;
  unknown.streams =
    (startedAtMs ?? scope.keptFromMs) < scope.keptFromMs
      ? "beyond-kept"
      : "not-reported";
  return null;
}

function observedOf(streams: readonly Stream[] | null): RunRecord["observed"] {
  const models = [...new Set(streams?.map(({ model }) => model))].sort();
  const evidence =
    models.length > 1 ? "mixed" : models.length === 1 ? "reported" : "none";
  return { models, evidence };
}

function failureOf(terminal: string | null, unknown: Unknowns) {
  if (terminal === null) {
    unknown.failure = "running";
    return null;
  }
  return terminal in FAILURES ? (FAILURES[terminal] ?? null) : "unclassified";
}

/** A confirmed charge belongs to a run only when no other run shares its work. */
function costOf(
  workId: string,
  scope: Scope,
  unknown: Unknowns,
): RunRecord["cost"] {
  const charged = scope.charges.get(workId);
  const isShared = (scope.runsOf.get(workId) ?? 0) > 1;
  if (!charged) unknown.confirmed = "not-confirmed";
  else if (isShared) unknown.confirmed = "unapportioned";
  unknown.estimate = "no-price-source";
  return {
    confirmed: charged && !isShared ? sumByCurrency(charged) : null,
    estimate: null,
  };
}

function appliedOf(
  target: LaunchTarget,
  unknown: Unknowns,
): RunRecord["applied"] {
  if (!target.route) unknown.route = "not-recorded";
  const { runner, supplier, tier, effort } = target.route ?? {};
  const known = (value: string | undefined) => value ?? null;
  return {
    runner: known(runner),
    supplier: known(supplier),
    tier: known(tier),
    effort: known(effort),
    model: target.model,
  };
}

function recordOf(db: Queries, row: LaunchRow, scope: Scope): RunRecord {
  const attempt = storedInteger(row.attempt_no, "attempt number", 1);
  const target = parseStoredJson(row.target_body) as LaunchTarget;
  const unknown: Unknowns = {
    issueType: "not-recorded",
    issueSize: "not-recorded",
  };
  const streams = streamsOf(db, row, attempt, scope, unknown);
  return {
    workId: row.work_id,
    attempt,
    kind: target.workflow,
    applied: appliedOf(target, unknown),
    observed: observedOf(streams),
    issueType: null,
    issueSize: null,
    failure: failureOf(row.terminal, unknown),
    ...publication(db, row, attempt, scope, unknown),
    streams,
    cost: costOf(row.work_id, scope, unknown),
    unknown,
  };
}

/** One issue's runs for a reader whose sight the caller resolved from its
 * current grant. A run the reader cannot see whole is counted as withheld;
 * a purged one is left out without a trace. */
export function readRunRecords(
  db: Queries,
  sight: Sight,
  issue: string,
  nowMs: number,
): RunRecords {
  const openings = openedByWork(db, [issue]).filter(
    (pull) => pull.workId === issue,
  );
  const pullIds = [...new Set(openings.map(({ pullId }) => pullId))];
  const boundaries = boundaryReader(db);
  const hasPurges = purgedSince(db, 0);
  let withheld = 0;
  const rows = launches(db, [issue, ...pullIds]).filter((row) => {
    const boundary = boundaries.ofInputs(row.work_id);
    if (
      hasPurges &&
      (boundary.length === 0 || isPurged(db, boundary, Number(row.started)))
    )
      return false;
    if (sight.of(boundaries.qualifiedInputs(row.work_id)) === "visible")
      return true;
    withheld += 1;
    return false;
  });
  const runsOf = new Map<string, number>();
  for (const { work_id } of rows)
    runsOf.set(work_id, (runsOf.get(work_id) ?? 0) + 1);
  const seen = [...runsOf.keys()];
  const charges = Map.groupBy(
    readCharges(
      db,
      sql`conflicted=0 AND work_id IN (SELECT value FROM json_each(${JSON.stringify(seen)}))`,
    ),
    ({ workId }) => workId ?? "",
  );
  const issueAttempts = rows
    .filter((row) => row.work_id === issue)
    .map((row) => storedInteger(row.attempt_no, "attempt number", 1));
  const scope: Scope = {
    issue,
    openings,
    firstAttempt: issueAttempts.length ? Math.min(...issueAttempts) : undefined,
    keptFromMs: horizons(nowMs).evidenceMs,
    runsOf,
    charges,
  };
  const unassignedCharges = [...charges.entries()]
    .filter(([workId]) => (runsOf.get(workId) ?? 0) > 1)
    .flatMap(([workId, amounts]) =>
      sumByCurrency(amounts).map((amount) => ({ workId, ...amount })),
    );
  return {
    schema: RUN_RECORDS_SCHEMA,
    issue,
    runs: rows.map((row) => recordOf(db, row, scope)),
    withheld,
    unassignedCharges,
  };
}
