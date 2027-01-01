// Scope: the measurements in one accepted host result: the run, the tokens it
// used, the context it applied, what it learned, the checks it ran and the
// charges it names. Free text in the result is not kept.
import type { WorkResultRequest } from "@jig/protocol/contract";
import { sql } from "drizzle-orm/sql";
import {
  HubStorageError,
  type Queries,
  storedInteger,
  type ReviewDigest,
} from "../connection.ts";
import { canonicalJson, parseStoredJson } from "../records.ts";
import {
  type BoundaryReader,
  boundaryKey,
  boundaryReader,
} from "./boundary.ts";
import {
  type Fact,
  insertFact,
  isErased,
  keepFact,
  storedFacts,
  trimmedFacts,
} from "./facts.ts";
import { trimmedClaimsOf, trimmedRelativesOf } from "./lineage.ts";
import { contentDigest, digestOf, type Fields, fields } from "./model.ts";
import { dayOf } from "./periods.ts";
import { otherReport } from "./other-report.ts";
import { keepReviewAnswers } from "./review-answers.ts";
import { keepRunRecord, statementOf } from "./run-record.ts";
import { type Change, changeOf, evidenceChanged } from "./publish.ts";
import { claimsOf } from "./samples.ts";

export type WorkResult = WorkResultRequest["payload"];
type RunEvidence = NonNullable<WorkResult["runEvidence"]>;

/** A result that the caller has accepted for the attempt it names. */
export interface AcceptedResult {
  readonly hostId: string;
  /** What the work order acts on. */
  readonly target: string;
  readonly generation: number;
  readonly result: WorkResult;
  readonly receivedAtMs: number;
  readonly reviewDigest?: ReviewDigest | undefined;
}

/** Leave out what the host left out. A missing part stays missing. */
function stated(parts: Fields): Fields {
  return Object.fromEntries(
    Object.entries(parts).filter(([, value]) => value !== undefined),
  );
}

/** The rows beside a report, so that a change to any of them shows in it. */
const partsDigest = ({ usage, executionMeta, learningSignals }: WorkResult) =>
  digestOf([
    usage?.tokenBreakdown ?? null,
    executionMeta?.appliedContextBundles ?? null,
    learningSignals ?? null,
  ]);

/** The report that a signal names, by signal. Most name none. */
function signalArtifacts({ learningSignals = [] }: WorkResult) {
  const named = learningSignals.flatMap(({ signalId, artifactId }) =>
    artifactId === undefined ? [] : [[signalId, artifactId] as const],
  );
  return named.length > 0 ? Object.fromEntries(named) : undefined;
}

function runDetails(result: WorkResult): Fields {
  const { runEvidence, executionMeta, usage } = result;
  const { charges, verification, coverage, ...run } = runEvidence ?? {};
  const { appliedContextBundles: bundles, ...execution } = executionMeta ?? {};
  const { tokenBreakdown: _lines, ...usageTotals } = usage ?? {};
  return stated({
    version: 1,
    outcome: result.outcome,
    resultKind: result.resultKind,
    evidenceRevision: result.evidenceRevision,
    patchDigest: "patchDigest" in result ? result.patchDigest : undefined,
    artifactDigests: result.artifactDigests,
    run: runEvidence && stated(run),
    execution: executionMeta && stated(execution),
    usage: usage && stated(usageTotals),
    actor: result.actorAttribution,
    bundles: bundles !== undefined,
    signalArtifacts: signalArtifacts(result),
    parts: partsDigest(result),
  });
}

/** What every fact of one report has in common. */
function reportFact({ hostId, target, generation, result }: AcceptedResult) {
  const { workId, attempt, runEvidence } = result;
  return {
    partition: "work",
    source: canonicalJson(["host", hostId]),
    binding: target,
    coverage: runEvidence?.coverage ?? "unknown",
    workId,
    attempt,
    generation,
    hostId,
    runId: runEvidence?.runId ?? null,
    parentRunId: runEvidence?.parentRunId ?? null,
  };
}

function insertLines(tx: Queries, fact: Fact, { usage }: WorkResult) {
  const { partition, source, eventId, revision } = fact;
  const lines = usage?.tokenBreakdown ?? [];
  for (const [ordinal, line] of lines.entries())
    tx.run(sql`INSERT INTO token_line(p,source,event_id,revision,ordinal,provider,model,stage,source_event_id,
        started_ms,ended_ms,input_tokens,output_tokens,cache_read,cache_write,reasoning)
      VALUES (${partition},${source},${eventId},${revision},${ordinal},${line.provider},${line.model},
        ${line.stage ?? null},${line.sourceEventId ?? null},${line.startedAtMs},${line.endedAtMs},
        ${line.inputTokens},${line.outputTokens},${line.cacheReadTokens ?? null},
        ${line.cacheWriteTokens ?? null},${line.reasoningTokens ?? null})`);
}

function insertBundles(
  tx: Queries,
  { partition, source, eventId, revision }: Fact,
  { executionMeta }: WorkResult,
) {
  const bundles = executionMeta?.appliedContextBundles ?? [];
  for (const [ordinal, bundle] of bundles.entries())
    tx.run(sql`INSERT INTO applied_bundle(p,source,event_id,revision,ordinal,bundle_id,repo,commit_sha,digest)
      VALUES (${partition},${source},${eventId},${revision},${ordinal},${bundle.bundleId},${bundle.repoId},
        ${bundle.commitSha},${bundle.digest})`);
}

function insertSignals(
  tx: Queries,
  { partition, source, eventId, revision }: Fact,
  { learningSignals = [] }: WorkResult,
) {
  const signals = new Map(
    learningSignals.map((signal) => [signal.signalId, signal]),
  );
  for (const signal of signals.values())
    tx.run(sql`INSERT INTO learning_signal(p,source,event_id,revision,signal_id,category,target_ref,summary_digest)
      VALUES (${partition},${source},${eventId},${revision},${signal.signalId},${signal.category},
        ${signal.targetRef},${signal.summaryDigest})`);
}

interface ChangesBelow {
  readonly reports: readonly Change[];
  /** Only claims changed here. The runs of these places count as before. */
  readonly claims: readonly Change[];
}

/** Where the reports of a run and of the runs below it are counted, and where
 * the claims of their charges are. A parent that includes its children changes
 * what they add, and with it which of the other claims of their charges stands,
 * on whatever day. The line down goes on past runs whose reports were trimmed. */
function changesBelow(
  tx: Queries,
  boundaries: BoundaryReader,
  runId: string | null,
): ChangesBelow {
  if (runId === null) return { reports: [], claims: [] };
  const below = tx.all<{
    at: bigint;
    work_id: string | null;
    boundary: string | null;
    charge: string | null;
  }>(
    sql`WITH RECURSIVE below(run) AS (
          VALUES(${runId})
          UNION SELECT o.run_id FROM below JOIN observation AS o ON o.parent_id=below.run
            WHERE o.p='work' AND o.run_id IS NOT NULL
          UNION SELECT json_extract(n.lineage,'$.run') FROM below JOIN trimmed_evidence AS n
            ON n.p='work' AND json_extract(n.lineage,'$.parent')=below.run
            WHERE json_extract(n.lineage,'$.run') IS NOT NULL)
        SELECT DISTINCT COALESCE(o.occurred_ms,o.observed_ms) AS at,o.work_id,o.boundary,
          CASE WHEN substr(o.event_id,1,10)='["charge",' THEN o.event_id END AS charge
        FROM below JOIN observation AS o ON o.run_id=below.run WHERE o.p='work'
          AND substr(o.event_id,1,10) IN ('["result",','["charge",')`,
  );
  const charges = new Map(
    below.flatMap(({ charge }) => {
      if (charge === null) return [];
      const [, provider, accountId, chargeId] = parseStoredJson(
        charge,
      ) as unknown[];
      const named = { provider, accountId, chargeId };
      return [[canonicalJson(named), named] as const];
    }),
  );
  const reports = below
    .filter(({ charge }) => charge === null)
    .map(({ at, work_id, boundary }) => ({
      atMs: storedInteger(at, "counted time"),
      boundary: boundary ?? boundaryKey(boundaries.ofInputs(work_id)),
    }));
  const placeOf = ({ atMs, boundary }: Change) =>
    canonicalJson([dayOf(atMs), boundary]);
  const known = new Set(reports.map(placeOf));
  const claims = [...charges.values()]
    .flatMap((charge) => claimsOf(tx, charge))
    .map((claim) => changeOf(boundaries, claim))
    .filter((change) => !known.has(placeOf(change)));
  return { reports, claims };
}

/** The other report on this attempt can have counted a part that this one
 * counts from now on. It is found without the name of a run. */
function otherReportChanged(
  tx: Queries,
  boundaries: BoundaryReader,
  { partition, source, observedAtMs }: ReturnType<typeof runFact>,
  { workId, attempt, resultKind }: WorkResult,
) {
  const eventId = otherReport(workId, attempt, resultKind);
  const other = { partition, source, eventId };
  const changes = [
    ...storedFacts(tx, other).map((row) => changeOf(boundaries, row)),
    ...trimmedFacts(tx, other).map(({ countedAtMs: atMs, boundary }) => ({
      atMs,
      boundary,
    })),
  ];
  evidenceChanged(tx, partition, ["run"], changes, observedAtMs);
}

function runFact(accepted: AcceptedResult) {
  const { result, receivedAtMs } = accepted;
  const { workId, attempt, resultKind, actorAttribution } = result;
  return {
    ...reportFact(accepted),
    eventId: canonicalJson(["result", workId, attempt, resultKind]),
    occurredAtMs: result.completedAtMs,
    observedAtMs: receivedAtMs,
    externalActorId: actorAttribution?.externalActorId ?? null,
    details: runDetails(result),
  };
}

/** Keep the report of a run once. The contract has no revision for a corrected
 * run, so a report that says something else leaves the run disputed. Answers
 * what changed below a new report. `keepClaims` settles the claims among it
 * together with its own, so that a report counts an old day again once. */
function keepRun(
  tx: Queries,
  accepted: AcceptedResult,
): ChangesBelow | undefined {
  const { result, receivedAtMs } = accepted;
  const named = runFact(accepted);
  if (isErased(tx, { ...named, revision: 1 })) return undefined;
  const trimmed = trimmedFacts(tx, named);
  const stored = storedFacts(tx, named);
  const known = [
    ...stored.map((row) => ({
      runId: row.runId,
      revision: row.revision,
      digest: contentDigest(row),
    })),
    // What is left of a trimmed report counts for any run, until its day has
    // expired. From then on it is only kept for the other report, and a report
    // of another run says nothing against it.
    ...trimmed.map((row) => ({
      ...row,
      runId: row.expired ? row.expired.run : named.runId,
    })),
  ];
  const digest = contentDigest(named);
  if (known.some((report) => report.digest === digest)) return undefined;
  const other = known.find(({ runId }) => runId === named.runId);
  const fact: Fact = {
    ...named,
    revision: Math.max(0, ...known.map(({ revision }) => revision)) + 1,
    ...(other && {
      coverage: "unknown",
      details: { ...named.details, disputedBy: other.digest },
    }),
  };
  insertFact(tx, fact);
  for (const insert of [insertLines, insertBundles, insertSignals])
    insert(tx, fact, result);
  const boundaries = boundaryReader(tx);
  const below = changesBelow(tx, boundaries, named.runId);
  evidenceChanged(
    tx,
    "work",
    ["run", "claim"],
    [
      changeOf(boundaries, { ...fact, workId: result.workId }),
      ...stored.map((row) => changeOf(boundaries, row)),
      ...trimmed.map(({ countedAtMs: atMs, boundary }) => ({ atMs, boundary })),
      ...below.reports,
      ...trimmedRelativesOf(
        tx,
        named,
        fields(named.details.run)?.includesChildren === true,
      ),
    ],
    receivedAtMs,
  );
  otherReportChanged(tx, boundaries, named, result);
  const report = { ...fact, runId: named.runId };
  const lines = result.usage?.tokenBreakdown ?? [];
  keepRunRecord(
    tx,
    result,
    [statementOf(report, lines, result.leaseId)],
    [boundaries.ofInputs(result.workId)],
    receivedAtMs,
  );
  return below;
}

function keepReceipts(
  tx: Queries,
  accepted: AcceptedResult,
  { runId, verification = [] }: RunEvidence,
) {
  const { workId, attempt } = accepted.result;
  for (const receipt of verification)
    keepFact(
      tx,
      {
        ...reportFact(accepted),
        eventId: canonicalJson([
          "check",
          workId,
          attempt,
          runId,
          receipt.checkId,
          receipt.attempt,
        ]),
        revision: receipt.revision,
        occurredAtMs: null,
        observedAtMs: receipt.observedAtMs,
        details: { version: 1, receipt: stated({ ...receipt }) },
      },
      { nowMs: accepted.receivedAtMs },
    );
}

/** A reported charge is a claim. It is never spend until it is confirmed. */
function keepClaims(
  tx: Queries,
  accepted: AcceptedResult,
  { runId, stage, charges = [] }: RunEvidence,
  belowNewReport: ChangesBelow | undefined,
) {
  const { workId, attempt, completedAtMs } = accepted.result;
  const boundaries = boundaryReader(tx);
  const changes: Change[] = [];
  for (const charge of charges) {
    const { provider, accountId, chargeId } = charge;
    const kept = keepFact(
      tx,
      {
        ...reportFact(accepted),
        eventId: canonicalJson([
          "charge",
          provider,
          accountId,
          chargeId,
          workId,
          attempt,
          runId,
        ]),
        revision: charge.revision,
        occurredAtMs: charge.occurredAtMs,
        observedAtMs: completedAtMs,
        details: { version: 1, stage, charge: { ...charge } },
      },
      { nowMs: accepted.receivedAtMs },
    );
    // Another report of this charge may have stood for it until now, or
    // counted it before it was trimmed.
    if (kept === "stored" || kept === "disputed")
      changes.push(
        ...claimsOf(tx, { ...charge }).map((row) => changeOf(boundaries, row)),
        ...trimmedClaimsOf(tx, { ...charge }),
      );
  }
  if (changes.length > 0) {
    // The claims that this report stored are in the list already.
    const below = belowNewReport ?? changesBelow(tx, boundaries, runId);
    changes.push(...below.reports, ...below.claims);
  } else changes.push(...(belowNewReport?.claims ?? []));
  evidenceChanged(tx, "work", ["claim"], changes, accepted.receivedAtMs);
}

/** Store everything one accepted result measured. The same result again adds
 * nothing and keeps the source and the times of the first. */
export function foldWorkResult(tx: Queries, accepted: AcceptedResult) {
  const { runEvidence, usage } = accepted.result;
  if (
    usage?.tokenBreakdown.some(
      ({ startedAtMs, endedAtMs }) => endedAtMs < startedAtMs,
    )
  )
    throw new HubStorageError("invalid-input", "a token line ends too early");
  const below = keepRun(tx, accepted);
  const { result, receivedAtMs, reviewDigest } = accepted;
  keepReviewAnswers(tx, result, receivedAtMs, reviewDigest);
  // Without this part the report names no run, and so no claims below it.
  if (!runEvidence) return;
  keepReceipts(tx, accepted, runEvidence);
  keepClaims(tx, accepted, runEvidence, below);
}
