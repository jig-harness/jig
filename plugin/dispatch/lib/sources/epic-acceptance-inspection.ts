/** A finished epic's governed reads, retained with every issue they depend on. */
import { OutboundError } from "../../../shared/outbound/failure.ts";
import { type Failure, failed } from "../../../shared/outcome.ts";
import { readEpicWatermark } from "../../../skills/do-item/scripts/lib/epic-acceptance.ts";
import { EpicSweepError } from "../../../skills/do-item/scripts/lib/epic-sweep-plan.ts";
import {
  CLOSED_STATE_TYPES,
  type Tracker,
  TrackerRequestError,
} from "../../../skills/do-item/scripts/lib/tracker/port.ts";
import type { ReconcileVocabulary } from "../../../skills/do-item/scripts/reconcile_parent_status.ts";
import {
  type EpicAcceptanceBinding,
  type EpicAcceptanceComments,
  readAcceptanceComments,
} from "../epic-acceptance-decision.ts";
import { readFailureOf, readFailureOfError } from "../read-failures.ts";
import { failureText } from "../text.ts";
import type { ReadFailure, Unplaced } from "../types.ts";
import { ended, passedRead, type TickBound } from "./bounded.ts";
import type { FinishedEpic } from "./served.ts";
import { REREAD_MS } from "./served-reads.ts";

const INSPECTIONS_PER_TICK = 5;
const INSPECTION_MS = 30_000;
/** Raised when the kept shape changes, so an earlier release's readings are read anew. */
const FACT_VERSION = 1;

export function epicInspectionBudget(): { remaining: number } {
  return { remaining: INSPECTIONS_PER_TICK };
}

interface Epoch {
  updatedAt: string | null;
  metadata: number;
  children: [key: string, revision: number][];
}

interface InspectionFact {
  binding: EpicAcceptanceBinding;
  comments: EpicAcceptanceComments;
  /** What `FinishedEpic.writerAssigned` answered; `null` when it did not read. */
  trusted: boolean | null;
}

/** Why an epic has no usable reading. */
interface Problem {
  reason: string;
  /** A call failed, which fails the repository's turn as its class says. */
  readFailed?: true;
  failure?: ReadFailure | undefined;
}

/** What the last inspection of an epic answered, and the facts that answer holds for. */
interface KeptInspection {
  /** `null` when the epic is to be read again at its next turn: what was known of it stands until then. */
  epoch: Epoch | null;
  /** Where `epoch` is `null`, the last reading there was. */
  fact: InspectionFact | null;
  problem?: Problem;
}

export type EpicAcceptanceInspection = FinishedEpic &
  InspectionFact & {
    factKind: string;
    /** The epic moved since this reading and waits for its turn: a person's need stands, and nothing starts from it. */
    stale?: true;
  };

interface InspectionOptions {
  vocabulary: ReconcileVocabulary;
  budget: ReturnType<typeof epicInspectionBudget>;
  bound?: TickBound | undefined;
  endedRecords?: ReadonlySet<string>;
  /** This dispatcher's claim digest (`epicClaimHost`). */
  host: string;
}

const closed = (state: string) =>
  CLOSED_STATE_TYPES.some((type) => state === type);

function epochOf(epic: FinishedEpic, children: readonly string[]): Epoch {
  const { issue, view } = epic;
  const metadata = (key: string) => view.metadataEpoch?.(key) ?? view.readAt;
  return {
    updatedAt: issue.updatedAt ?? null,
    metadata: metadata(issue.identifier),
    children: children.map((key) => [key, metadata(key)]),
  };
}

function fresh(
  { at, value: { epoch, fact } }: { at: number; value: KeptInspection },
  epic: FinishedEpic,
  endedRecords: ReadonlySet<string> | undefined,
): boolean {
  if (epoch === null) return false;
  if (fact !== null && settledLocally(fact.comments, endedRecords))
    return false;
  // Where no probe names what moved, a reading holds as long as a probed queue goes between whole ones.
  if (epic.view.unprobed === true)
    return (
      epoch.updatedAt !== null &&
      epoch.updatedAt === (epic.issue.updatedAt ?? null) &&
      epic.view.readAt - at < REREAD_MS
    );
  const current = epochOf(
    epic,
    epoch.children.map(([key]) => key),
  );
  return (
    current.updatedAt === epoch.updatedAt &&
    current.metadata === epoch.metadata &&
    current.children.every(
      ([, revision], i) => revision === epoch.children[i]?.[1],
    )
  );
}

/** Read one epic's scope and comments. A failed call rejects, and an epic that cannot be reviewed as it stands is an answer. */
async function inspect(
  tracker: Tracker,
  epic: FinishedEpic,
  { vocabulary, bound, host }: InspectionOptions,
  previous: InspectionFact | null,
): Promise<KeptInspection> {
  const key = epic.issue.identifier;
  const timer = AbortSignal.timeout(INSPECTION_MS);
  const signal =
    bound === undefined ? timer : AbortSignal.any([bound.signal, timer]);
  const scope = await readEpicWatermark(tracker, key, vocabulary, signal);
  const epoch = epochOf(
    epic,
    scope.childDetail.map((child) => child.key),
  );
  if (
    closed(scope.epic.state.type) ||
    scope.childDetail.length === 0 ||
    scope.childDetail.some(
      (child) =>
        !closed(child.stateType) &&
        child.disposition !== "person-check" &&
        child.disposition !== "extractable-tail",
    )
  )
    return {
      epoch,
      fact: null,
      problem: {
        reason: "the epic or its children changed during acceptance inspection",
      },
    };
  const { comments } = await tracker.issueComments(key, signal);
  const reading = readAcceptanceComments(key, comments, {
    host,
    nowMs: epic.view.readAt,
  });
  // A comment that counts only once it reads may read on a later tick.
  if (!reading.ok)
    return {
      epoch: null,
      fact: previous,
      problem: { reason: reading.failure.reason },
    };
  const fact = {
    binding: {
      childWatermark: scope.childWatermark,
      epicDescHash: scope.epicDescHash,
    },
    comments: reading.value,
  };
  try {
    return { epoch, fact: { ...fact, trusted: await epic.writerAssigned() } };
  } catch (error) {
    // Only a pass that starts by itself needs the assigner: a verdict still shows.
    return {
      epoch: null,
      fact: { ...fact, trusted: null },
      problem: {
        reason: `who assigned the epic did not read: ${failureText(error)}`,
      },
    };
  }
}

function settledLocally(
  reading: EpicAcceptanceComments,
  records: ReadonlySet<string> | undefined,
): boolean {
  return (
    records !== undefined &&
    reading.claims.some(
      (claim) =>
        claim.payload.outcome == null && records.has(claim.payload.launchId),
    )
  );
}

/** Why the tick cannot send this epic's calls at all; `null` when it can. */
function offline(
  { view }: FinishedEpic,
  bound: TickBound | undefined,
): Failure | null {
  if (view.limited !== null)
    return failed("unreadable", failureText(view.limited), view.limited)
      .failure;
  if (view.unavailable !== undefined)
    return failed("unreadable", view.unavailable, view.unavailableCause)
      .failure;
  return ended(bound) ? passedRead("acceptance was inspected").failure : null;
}

interface Inspected {
  read: EpicAcceptanceInspection[];
  unread: Unplaced[];
  /** The epics whose newest facts are still to be read, so a person's need about one stands. */
  standing: string[];
}

function unreadRow(
  { issue }: FinishedEpic,
  { reason, readFailed, failure }: Problem,
): Unplaced {
  return {
    target: issue.identifier,
    title: issue.title,
    url: issue.url,
    record: "tracker",
    reason: `epic acceptance could not be inspected: ${reason}`,
    ...(readFailed === undefined ? {} : { readFailed }),
    ...(failure === undefined ? {} : { failure }),
  };
}

/** A missing issue, or a record that cannot be reviewed, is the epic's own answer. Any other error is a failed read. */
function problemOf(error: unknown): Problem {
  const reason = failureText(error);
  const answered =
    error instanceof EpicSweepError ||
    error instanceof TrackerRequestError ||
    (error instanceof OutboundError && error.code === "not-found");
  if (answered) return { reason };
  return { reason, readFailed: true, failure: readFailureOfError(error) };
}

/** Serve the epic's kept reading, or spend one inspection on a new one. */
async function inspectEpic(
  tracker: Tracker,
  epic: FinishedEpic,
  factKind: string,
  options: InspectionOptions,
  out: Inspected,
): Promise<void> {
  const { issue, view } = epic;
  const key = issue.identifier;
  const previous = view.judged?.kept<KeptInspection>(key, factKind);
  const refuse = (problem: Problem) =>
    void out.unread.push(unreadRow(epic, problem));
  const serve = (kept: KeptInspection, stale: boolean) => {
    const { epoch, fact, problem } = kept;
    if (epoch === null) out.standing.push(key);
    if (fact !== null)
      out.read.push({
        ...epic,
        ...fact,
        factKind,
        ...(stale ? { stale } : {}),
      });
    if (problem !== undefined) refuse(problem);
  };
  if (previous !== undefined && fresh(previous, epic, options.endedRecords))
    return serve(previous.value, false);
  if (options.budget.remaining <= 0)
    return previous === undefined
      ? void out.standing.push(key)
      : serve(previous.value, true);
  const stopped = offline(epic, options.bound);
  if (stopped !== null)
    return refuse({
      reason: stopped.reason,
      readFailed: true,
      failure: readFailureOf(stopped),
    });
  options.budget.remaining--;
  const before = previous?.value.fact ?? null;
  const reason = previous?.value.problem?.reason;
  const current = await inspect(tracker, epic, options, before).catch(
    (error: unknown): KeptInspection => {
      const problem = problemOf(error);
      // The tracker may have moved under the read, so an answer stands once it comes twice.
      return problem.readFailed === true || problem.reason !== reason
        ? { epoch: null, fact: before, problem }
        : { epoch: epochOf(epic, []), fact: null, problem };
    },
  );
  view.judged?.keep(
    key,
    factKind,
    current,
    current.epoch?.children.map(([child]) => child) ?? [],
  );
  serve(current, current.fact === before);
}

/**
 * Inspect the epics whose facts moved, the ones longest without an
 * inspection first, within the tick's allowance. The others keep their last
 * reading until their turn.
 */
export async function inspectFinishedEpics(
  tracker: Tracker,
  epics: readonly FinishedEpic[],
  options: InspectionOptions,
): Promise<Inspected> {
  const out: Inspected = { read: [], unread: [], standing: [] };
  const factKind = JSON.stringify([
    "epic acceptance",
    FACT_VERSION,
    options.vocabulary,
  ]);
  const inspectedAt = ({ issue, view }: FinishedEpic) =>
    view.judged?.kept(issue.identifier, factKind)?.at ?? 0;
  const reviewable = epics.filter(({ issue }) => issue.isEpic);
  for (const { issue } of epics.filter(({ issue }) => !issue.isEpic))
    out.unread.push({
      target: issue.identifier,
      title: issue.title,
      url: issue.url,
      record: "tracker",
      reason:
        "the parent has no epic issue type or label for an acceptance review",
    });
  for (const epic of reviewable
    .map((row) => ({ row, at: inspectedAt(row) }))
    .sort((a, b) => a.at - b.at)
    .map(({ row }) => row))
    await inspectEpic(tracker, epic, factKind, options, out);
  return out;
}
