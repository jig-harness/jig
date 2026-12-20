// Scope: what one piece of evidence adds to the totals of its day. A fact that
// states no value adds a missing count and never a zero. What two reports say
// about the same run or the same charge is counted once.
import { sql } from "drizzle-orm/sql";
import type { Queries } from "../connection.ts";
import { canonicalJson } from "../records.ts";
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
}

const sample = (
  measure: Measure,
  value: number | null,
  dimensions: Dimensions = {},
): Sample => ({ measure, dimensions, value });

const whole = (value: unknown) =>
  typeof value === "number" && Number.isSafeInteger(value) ? value : null;

const text = (value: unknown) =>
  typeof value === "string" ? value : "unknown";

export const isDisputed = ({ details }: Pick<Evidence, "details">) =>
  details.disputedBy !== undefined;

/** One fact, or a missing one while two statements of it disagree. */
const counted = (row: Evidence, measure: Measure, dimensions?: Dimensions) =>
  sample(measure, isDisputed(row) ? null : 1, dimensions);

const RESULTS = sql.raw(`substr(o.event_id,1,10)='["result",'`);

const reportsOf = (tx: Queries, runId: string) =>
  readEvidence(
    tx,
    sql`o.p='work' AND o.run_id=${runId} AND ${RESULTS} AND ${newestSql}`,
  );

/** Whether a run above this one, whose figures include its children, states the
 * figure as well. The parent's figure then already holds this one. */
function inParent(
  tx: Queries,
  row: Evidence,
  states: (parent: Evidence) => boolean,
): boolean {
  const seen = new Set([row.runId]);
  for (let above = row.parentRunId; above !== null && !seen.has(above); ) {
    seen.add(above);
    const parents = reportsOf(tx, above);
    if (
      parents.some(
        (parent) =>
          fields(parent.details.run)?.includesChildren === true &&
          states(parent),
      )
    )
      return true;
    above = parents[0]?.parentRunId ?? null;
  }
  return false;
}

const TOKENS = [
  ["input-tokens", "inputTokens"],
  ["output-tokens", "outputTokens"],
  ["cache-read-tokens", "cacheReadTokens"],
  ["cache-write-tokens", "cacheWriteTokens"],
  ["reasoning-tokens", "reasoningTokens"],
] as const;

/** A proposal and the terminal report of one run carry the same usage. */
function reportedAgain(tx: Queries, row: Evidence): boolean {
  return (
    row.details.resultKind === "proposal" &&
    readEvidence(
      tx,
      sql`o.p='work' AND o.source=${row.source} AND o.run_id IS ${row.runId}
        AND o.event_id=${canonicalJson(["result", row.workId, row.attempt, "terminal"])}`,
    ).length > 0
  );
}

function tokenSamples(tx: Queries, row: Evidence): Sample[] {
  const usedIn = (parent: Evidence) => tokenLines(tx, parent).length > 0;
  if (reportedAgain(tx, row) || inParent(tx, row, usedIn)) return [];
  const lines = isDisputed(row) ? [] : tokenLines(tx, row);
  if (lines.length === 0)
    return TOKENS.map(([measure]) => sample(measure, null));
  return lines.flatMap((line) =>
    TOKENS.map(([measure, column]) => {
      const { [column]: tokens, provider, model, stage } = line;
      return sample(measure, tokens, {
        provider,
        model,
        ...(stage === null ? {} : { stage }),
      });
    }),
  );
}

function runSamples(tx: Queries, row: Evidence): Sample[] {
  const { outcome, resultKind, execution } = row.details;
  const bundles = appliedBundles(tx, row);
  return [
    counted(row, "reports", { outcome: text(outcome) }),
    ...(resultKind === "terminal"
      ? [
          sample(
            "attempt-duration-ms",
            isDisputed(row) ? null : whole(fields(execution)?.durationMs),
          ),
        ]
      : []),
    ...tokenSamples(tx, row),
    sample("applied-bundles", bundles?.length ?? null),
    ...learningSignals(tx, row).map(({ category }) =>
      counted(row, "learning-signals", { category }),
    ),
  ];
}

/** Every claim of one charge, whoever reported it. */
export function claimsOf(tx: Queries, charge: Fields): Evidence[] {
  const { provider, accountId, chargeId } = charge;
  const key = canonicalJson(["charge", provider, accountId, chargeId]);
  const stem = key.slice(0, -1);
  return readEvidence(
    tx,
    sql`o.p='work' AND o.event_id>=${`${stem},`} AND o.event_id<${`${stem}-`} AND ${newestSql}
      ORDER BY o.revision DESC,o.source,o.event_id`,
  );
}

/** The one claim that stands for its charge. Reports of one charge may repeat
 * it, and reports that disagree leave its amount unknown. */
function claimSamples(tx: Queries, row: Evidence): Sample[] {
  const charge = fields(row.details.charge) ?? {};
  const claimedBy = (parent: Evidence) =>
    readEvidence(
      tx,
      sql`o.p='work' AND o.run_id=${parent.runId} AND substr(o.event_id,1,10)='["charge",' LIMIT 1`,
    ).length > 0;
  const claims = claimsOf(tx, charge).filter(
    (claim) => !inParent(tx, claim, claimedBy),
  );
  const [stands] = claims;
  if (stands?.source !== row.source || stands.eventId !== row.eventId)
    return [];
  const said = new Set(
    claims
      .filter(({ revision }) => revision === stands.revision)
      .map(({ details }) => canonicalJson(details.charge)),
  );
  return [
    sample(
      "reported-spend",
      isDisputed(row) || said.size > 1 ? null : whole(charge.amountMicros),
      { currency: text(charge.currency), stage: text(row.details.stage) },
    ),
  ];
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
export function samplesOf(tx: Queries, row: Evidence): Sample[] {
  switch (row.kind) {
    case "run":
      return runSamples(tx, row);
    case "claim":
      return claimSamples(tx, row);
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
      return [counted(row, "merges")];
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
