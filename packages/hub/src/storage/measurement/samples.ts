// Scope: what one piece of evidence adds to the totals of its day. A fact that
// states no value adds a missing count and never a zero. What two reports say
// about the same run or the same charge is counted once.
import { sql } from "drizzle-orm/sql";
import { first, type Queries, storedInteger } from "../connection.ts";
import { agentRunOf, allOpenedPulls } from "../publication.ts";
import { canonicalJson } from "../records.ts";
import { workIdOf } from "../work-id.ts";
import { type Boundary, union, workBoundary } from "./boundary.ts";
import type { StoredCharge } from "./charge-row.ts";
import {
  contentDigest,
  type Evidence,
  type Fields,
  fields,
  type Measure,
  newestSql,
  readEvidence,
} from "./model.ts";
import { appliedBundles, learningSignals, tokenLines } from "./run-parts.ts";

type Dimensions = Readonly<Record<string, string>>;

export interface Sample {
  readonly measure: Measure;
  readonly dimensions: Dimensions;
  readonly value: number | null;
  /** The fact that counts this instead. It is named here, because a total that
   * leaves this out still rests on that fact. */
  readonly countedIn?: Evidence;
  /** Additional repository boundary the sample rests on (e.g. a cross-repo
   * launch behind a merge's cycle time), unioned with the evidence's own. */
  readonly extraBoundary?: Boundary;
}

const sample = (
  measure: Measure,
  value: number | null,
  dimensions: Dimensions = {},
): Sample => ({ measure, dimensions, value });

const whole = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) ? value : null;

const nonNeg = (value: unknown) => {
  const n = whole(value);
  return n !== null && n >= 0 ? n : null;
};

const text = (value: unknown) =>
  typeof value === "string" ? value : "unknown";

export const isDisputed = ({ details }: Pick<Evidence, "details">) =>
  details.disputedBy !== undefined;

/** One fact, or a missing one while two statements of it disagree. */
const counted = (row: Evidence, measure: Measure, dimensions?: Dimensions) =>
  sample(measure, isDisputed(row) ? null : 1, dimensions);

const RESULTS = sql.raw(`substr(o.event_id,1,10)='["result",'`);
const CHARGES = sql.raw(`substr(o.event_id,1,10)='["charge",'`);

export const reportsOf = (tx: Queries, runId: string) =>
  readEvidence(
    tx,
    sql`o.p='work' AND o.run_id=${runId} AND ${RESULTS} AND ${newestSql}`,
  );

/** What the facts of one count ask about the runs above them and about the
 * other claims of their charges. */
export interface Relatives {
  readonly claimsOf: (charge: Fields) => readonly Evidence[];
  readonly reportsOf: (runId: string) => readonly Evidence[];
  /** Whether a run names a charge of its own. */
  readonly isClaimant: (run: Evidence) => boolean;
  /** Read what these claims will ask for in a few statements, however many they
   * are. What is not read ahead is read when it is asked for. */
  readonly readAhead: (claims: readonly Evidence[]) => void;
}

const chargeKey = ({ provider, accountId, chargeId }: Fields) =>
  canonicalJson([provider, accountId, chargeId]);

const listed = (values: Iterable<unknown>) =>
  sql`(SELECT value FROM json_each(${canonicalJson([...values])}))`;

/** The claims of all these charges, those of one in the order of `claimsOf`. */
function claimsOfAll(tx: Queries, charges: readonly Fields[]): Evidence[] {
  const stems = charges.map((charge) => {
    const { from, to } = claimEvents(charge);
    return [from, to];
  });
  return readEvidence(
    tx,
    sql`o.p='work' AND ${newestSql} ORDER BY o.revision DESC,o.source,o.event_id`,
    sql`json_each(${canonicalJson(stems)}) AS k CROSS JOIN observation AS o
      ON o.event_id>=CAST(json_extract(k.value,'$[0]') AS TEXT)
      AND o.event_id<CAST(json_extract(k.value,'$[1]') AS TEXT)`,
  );
}

/** Many facts have the same relatives, on one day and on several, so each is
 * read once. It must not outlive a write of evidence. */
export function relativesOf(tx: Queries): Relatives {
  const reports = new Map<string, readonly Evidence[]>();
  const claimants = new Map<string | null, boolean>();
  const claims = new Map<string, readonly Evidence[]>();
  return {
    claimsOf(charge) {
      const key = chargeKey(charge);
      const held = claims.get(key) ?? claimsOf(tx, charge);
      claims.set(key, held);
      return held;
    },
    reportsOf(runId) {
      const held = reports.get(runId) ?? reportsOf(tx, runId);
      reports.set(runId, held);
      return held;
    },
    isClaimant({ runId }) {
      const held =
        claimants.get(runId) ??
        readEvidence(
          tx,
          sql`o.p='work' AND o.run_id=${runId} AND ${CHARGES} LIMIT 1`,
        ).length > 0;
      claimants.set(runId, held);
      return held;
    },
    readAhead(rows) {
      const charges = new Map(
        rows.map(({ details }) => {
          const charge = fields(details.charge) ?? {};
          return [chargeKey(charge), charge] as const;
        }),
      );
      for (const key of claims.keys()) charges.delete(key);
      const found = claimsOfAll(tx, [...charges.values()]);
      const byCharge = Map.groupBy(found, ({ details }) =>
        chargeKey(fields(details.charge) ?? {}),
      );
      for (const key of charges.keys())
        claims.set(key, byCharge.get(key) ?? []);
      // One turn for each generation, as far up as anything is stored.
      for (let below = [...rows, ...found]; ; ) {
        const runs = new Set(
          below.flatMap(({ parentRunId }) =>
            parentRunId === null || reports.has(parentRunId)
              ? []
              : [parentRunId],
          ),
        );
        if (runs.size === 0) return;
        below = readEvidence(
          tx,
          sql`o.p='work' AND o.run_id IN ${listed(runs)} AND ${RESULTS} AND ${newestSql}`,
        );
        const byRun = Map.groupBy(below, ({ runId }) => runId);
        const claiming = new Set(
          tx
            .all<{ run: string }>(
              sql`SELECT DISTINCT o.run_id AS run FROM observation AS o
                WHERE o.p='work' AND o.run_id IN ${listed(runs)} AND ${CHARGES}`,
            )
            .map(({ run }) => run),
        );
        for (const run of runs) {
          reports.set(run, byRun.get(run) ?? []);
          claimants.set(run, claiming.has(run));
        }
      }
    },
  };
}

/** The run above one whose reports were all trimmed, from what is left of them. */
const trimmedParentOf = (tx: Queries, runId: string) =>
  first<{ parent: string }>(
    tx,
    sql`SELECT json_extract(lineage,'$.parent') AS parent FROM trimmed_evidence
      WHERE p='work' AND json_extract(lineage,'$.run')=${runId}
        AND json_extract(lineage,'$.parent') IS NOT NULL LIMIT 1`,
  )?.parent ?? null;

/** The report of a run above this one, whose figures include its children, if it
 * states the figure as well. The parent's figure then already holds this one.
 * The search goes on past a run whose reports were trimmed. */
function inParent(
  tx: Queries,
  relatives: Relatives,
  row: Evidence,
  states: (parent: Evidence) => boolean,
): Evidence | undefined {
  const seen = new Set([row.runId]);
  for (let above = row.parentRunId; above !== null && !seen.has(above); ) {
    seen.add(above);
    const parents = relatives.reportsOf(above);
    const holds = parents.find(
      (parent) =>
        fields(parent.details.run)?.includesChildren === true && states(parent),
    );
    if (holds) return holds;
    above = parents[0] ? parents[0].parentRunId : trimmedParentOf(tx, above);
  }
  return undefined;
}

const TOKENS = [
  ["input-tokens", "inputTokens"],
  ["output-tokens", "outputTokens"],
  ["cache-read-tokens", "cacheReadTokens"],
  ["cache-write-tokens", "cacheWriteTokens"],
  ["reasoning-tokens", "reasoningTokens"],
] as const;

/** The event of the other report on the same attempt. A worker's proposal and
 * its terminal report can both say what one run used. */
export const otherReport = (
  workId: unknown,
  attempt: unknown,
  resultKind: unknown,
) =>
  canonicalJson([
    "result",
    workId,
    attempt,
    resultKind === "terminal" ? "proposal" : "terminal",
  ]);

/** The other report of this run, if that is the one that counts a part of it:
 * the terminal report, unless only the proposal states the part. */
function inOtherReport(
  tx: Queries,
  row: Evidence,
  states: (report: Evidence) => boolean,
): Evidence | undefined {
  const { resultKind } = row.details;
  const eventId = otherReport(row.workId, row.attempt, resultKind);
  const [other] = readEvidence(
    tx,
    sql`o.p='work' AND o.source=${row.source} AND o.run_id IS ${row.runId} AND o.event_id=${eventId}
      AND ${newestSql}`,
  );
  if (!other) return undefined;
  const stated = states(other);
  const counts = stated === states(row) ? resultKind === "proposal" : stated;
  return counts ? other : undefined;
}

const elsewhere = (samples: readonly Sample[], countedIn?: Evidence) =>
  countedIn ? samples.map((each) => ({ ...each, countedIn })) : samples;

function tokenSamples(
  tx: Queries,
  row: Evidence,
  relatives: Relatives,
): readonly Sample[] {
  const states = (report: Evidence) => tokenLines(tx, report).length > 0;
  const lines = isDisputed(row) ? [] : tokenLines(tx, row);
  const samples =
    lines.length === 0
      ? TOKENS.map(([measure]) => sample(measure, null))
      : lines.flatMap((line) =>
          TOKENS.map(([measure, column]) => {
            const { [column]: tokens, provider, model, stage } = line;
            return sample(measure, tokens, {
              provider,
              model,
              ...(stage === null ? {} : { stage }),
            });
          }),
        );
  return elsewhere(
    samples,
    inOtherReport(tx, row, states) ?? inParent(tx, relatives, row, states),
  );
}

function bundleSamples(tx: Queries, row: Evidence): readonly Sample[] {
  return elsewhere(
    [sample("applied-bundles", appliedBundles(tx, row)?.length ?? null)],
    inOtherReport(tx, row, ({ details }) => details.bundles === true),
  );
}

function signalSamples(tx: Queries, row: Evidence): readonly Sample[] {
  return elsewhere(
    learningSignals(tx, row).map(({ category }) =>
      counted(row, "learning-signals", { category }),
    ),
    inOtherReport(tx, row, (report) => learningSignals(tx, report).length > 0),
  );
}

function proposalDurationMs(tx: Queries, row: Evidence): number | null {
  if (row.workId === null || row.attempt === null) return null;
  const eventId = otherReport(row.workId, row.attempt, "terminal");
  const proposals = readEvidence(
    tx,
    sql`o.p='work' AND o.source=${row.source} AND o.event_id=${eventId} AND ${newestSql}`,
  );
  const proposal =
    proposals.find((each) => each.runId === row.runId) ??
    (proposals.length === 1 ? proposals[0] : undefined);
  if (!proposal || isDisputed(proposal)) return null;
  return nonNeg(fields(proposal.details.execution)?.durationMs);
}

function launchDurationMs(tx: Queries, row: Evidence): number | null {
  if (row.workId === null || row.attempt === null) return null;
  const run = agentRunOf(tx, row.workId, row.attempt);
  if (run?.endedAtMs === undefined || run.endedAtMs < run.startedAtMs)
    return null;
  return run.endedAtMs - run.startedAtMs;
}

function durationMsOf(tx: Queries, row: Evidence): number | null {
  if (isDisputed(row)) return null;
  return (
    nonNeg(fields(row.details.execution)?.durationMs) ??
    proposalDurationMs(tx, row) ??
    launchDurationMs(tx, row)
  );
}

function firstLaunch(
  tx: Queries,
  workIds: readonly string[],
): { readonly startedAtMs: number; readonly extraBoundary: Boundary } | null {
  let earliest: number | null = null;
  const boundaries: Boundary[] = [];
  for (const workId of workIds) {
    const found = first<{ started: bigint | null }>(
      tx,
      sql`SELECT min(json_extract(evidence,'$.startedAtMs')) AS started
        FROM effect
        WHERE p='work' AND work_id=${workId} AND effect_kind='launch'
          AND json_extract(evidence,'$.startedAtMs') IS NOT NULL
          AND json_extract(target_body,'$.workflow') IN ('pickup','conflict.resolve','review.respond','ci.repair')`,
    );
    if (found?.started == null) continue;
    const ms = storedInteger(found.started, "launch start");
    earliest = earliest === null ? ms : Math.min(earliest, ms);
    boundaries.push(workBoundary(tx, workId));
  }
  return earliest === null
    ? null
    : { startedAtMs: earliest, extraBoundary: union(boundaries) };
}

/** The work that opened a pull, by the pull's own work ID. */
export type Openings = (pullId: string) => readonly string[];

/** Every opening, read once and only when a merge asks: a search for each merge
 * would read all effects again for every one of them. */
export function openingsOf(tx: Queries): Openings {
  let byPull: Map<string, { readonly workId: string }[]> | undefined;
  return (pullId) => {
    byPull ??= Map.groupBy(allOpenedPulls(tx), (opened) => opened.pullId);
    return (byPull.get(pullId) ?? []).map(({ workId }) => workId);
  };
}

function cycleTimeSample(
  tx: Queries,
  row: Evidence,
  openings: Openings,
): Sample {
  if (isDisputed(row) || row.occurredAtMs === null)
    return sample("cycle-time-ms", null);
  const pullId = workIdOf({ partition: row.partition, item: row.binding });
  if (!pullId) return sample("cycle-time-ms", null);
  const launch = firstLaunch(tx, [...new Set([pullId, ...openings(pullId)])]);
  if (launch === null) return sample("cycle-time-ms", null);
  const value =
    row.occurredAtMs < launch.startedAtMs
      ? null
      : row.occurredAtMs - launch.startedAtMs;
  return {
    ...sample("cycle-time-ms", value),
    extraBoundary: launch.extraBoundary,
  };
}

function runSamples(
  tx: Queries,
  row: Evidence,
  relatives: Relatives,
): Sample[] {
  const { outcome, resultKind } = row.details;
  return [
    counted(row, "reports", { outcome: text(outcome) }),
    ...(resultKind === "terminal"
      ? [sample("attempt-duration-ms", durationMsOf(tx, row))]
      : []),
    ...tokenSamples(tx, row, relatives),
    ...bundleSamples(tx, row),
    ...signalSamples(tx, row),
  ];
}

/** The bounds of the events that claim one charge. */
function claimEvents({ provider, accountId, chargeId }: Fields) {
  const key = canonicalJson(["charge", provider, accountId, chargeId]);
  const stem = key.slice(0, -1);
  return { from: `${stem},`, to: `${stem}-` };
}

/** Every claim of one charge, whoever reported it. */
export function claimsOf(tx: Queries, charge: Fields): Evidence[] {
  const { from, to } = claimEvents(charge);
  return readEvidence(
    tx,
    sql`o.p='work' AND o.event_id>=${from} AND o.event_id<${to} AND ${newestSql}
      ORDER BY o.revision DESC,o.source,o.event_id`,
  );
}

/** The one claim that stands for its charge. Reports of one charge may repeat
 * it, and reports that disagree leave its amount unknown. */
function claimSamples(
  tx: Queries,
  row: Evidence,
  relatives: Relatives,
): readonly Sample[] {
  const holderOf = (claim: Evidence) =>
    inParent(tx, relatives, claim, relatives.isClaimant);
  const charge = fields(row.details.charge) ?? {};
  const claims = relatives.claimsOf(charge).filter((claim) => !holderOf(claim));
  const [stands] = claims;
  const said = new Set(
    claims
      .filter(({ revision }) => revision === stands?.revision)
      .map(({ details }) => canonicalJson(details.charge)),
  );
  const isStanding =
    stands?.source === row.source && stands.eventId === row.eventId;
  return elsewhere(
    [
      sample(
        "reported-spend",
        isDisputed(row) || said.size > 1 ? null : whole(charge.amountMicros),
        { currency: text(charge.currency), stage: text(row.details.stage) },
      ),
    ],
    isStanding ? undefined : (holderOf(row) ?? stands),
  );
}

function eventSamples(row: Evidence): Sample[] {
  const event = fields(row.details.event) ?? {};
  if (row.kind === "review")
    return [counted(row, "review-events", { action: text(event.action) })];
  if (event.eventKind === "workflow")
    return [counted(row, "workflow-transitions", { state: text(event.state) })];
  const { requiredPulls } = event;
  return [
    sample(
      "required-pulls",
      Array.isArray(requiredPulls) ? requiredPulls.length : null,
    ),
  ];
}

const outcome = (row: Evidence, part: string, name: string): Dimensions => ({
  [name]: text(fields(row.details[part])?.[name]),
});

/** What a piece of evidence adds to the totals of the day it is counted on. */
export function samplesOf(
  tx: Queries,
  row: Evidence,
  openings: Openings,
  relatives: Relatives,
): readonly Sample[] {
  switch (row.kind) {
    case "run":
      return runSamples(tx, row, relatives);
    case "claim":
      return claimSamples(tx, row, relatives);
    case "receipt":
      return [
        counted(
          row,
          "verification-receipts",
          outcome(row, "receipt", "outcome"),
        ),
      ];
    case "response":
      return [
        counted(
          row,
          "response-proposals",
          outcome(row, "response", "disposition"),
        ),
      ];
    case "delivery":
    case "review":
      return eventSamples(row);
    case "merge":
      return [counted(row, "merges"), cycleTimeSample(tx, row, openings)];
    case "check":
      return [
        counted(row, "check-runs", outcome(row, "observation", "status")),
      ];
    case "finding":
      return [counted(row, "summary-findings")];
    case "thread":
      return [
        counted(row, "review-threads", {
          resolved: String(fields(row.details.thread)?.resolved === true),
        }),
      ];
    case "report":
      return [];
  }
}

/** A confirmed charge on the day it was made, or on the day its work merged. */
export function chargeSample(
  kind: "charge" | "merged",
  charge: StoredCharge,
): Sample {
  return sample(
    kind === "charge" ? "confirmed-spend" : "merged-spend",
    charge.conflicted ? null : charge.amountMicros,
    { currency: charge.currency },
  );
}

/** What a later statement about a check run would have to change to count. */
export const checkDigest = (row: Evidence) =>
  contentDigest({
    ...row,
    occurredAtMs: null,
    details: { status: fields(row.details.observation)?.status ?? null },
  });
