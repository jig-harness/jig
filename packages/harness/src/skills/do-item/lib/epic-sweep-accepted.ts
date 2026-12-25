/**
 * The verdict-backed closure modes of the epic sweep: `--close-accepted`
 * closes an epic on a confirmed clean `ACCEPT`, and `--settle-followups`
 * moves out the open children, records the operator steps and closes the epic
 * on a confirmed `ACCEPT-WITH-FOLLOWUPS`. Neither needs a sweep
 * proposal: the acceptance verdict and its metadata are what a person
 * confirms, through a reply whose last line binds the scope input, the
 * verdict and what the mode moves.
 */
import {
  childWatermark,
  newestEpicAcceptance,
  type EpicAcceptanceMetaPayload,
  type EpicVerdict,
  type DatedComment,
} from "../../../shared/epic-closure.ts";
import {
  epicChildDisposition,
  type ReconcileVocabulary,
} from "../../../shared/pickup/epic-child.ts";
import {
  type AcceptanceRead,
  type AcceptanceSnapshot,
  type AcceptanceTracker,
  type ClosureBinding,
  type ClosureMode,
  confirmationLine,
  type IntegrationReader,
  readAcceptance,
  scopeDigest,
  statusLeftovers as presentEntries,
  verdictConflicts,
} from "../../../shared/pickup/epic-acceptance.ts";
import {
  EpicSweepError,
  type ScopeAssessment,
} from "../../../shared/pickup/epic-sweep-plan.ts";
import {
  closeAcceptedEpic,
  prepareSweepTracker,
  readClosureConfirmation,
  validateSweepRemainder,
} from "./epic-sweep-tracker.ts";
import {
  type CommentFact,
  type Tracker,
  TrackerRequestError,
} from "../../../../../../plugin/shared/tracker/port.ts";

export type AcceptedTracker = AcceptanceTracker &
  Pick<
    Tracker,
    | "adapter"
    | "team"
    | "stateName"
    | "postComment"
    | "relate"
    | "updateIssue"
    | "transition"
  >;

export interface AcceptedContext {
  tracker: AcceptedTracker;
  vocabulary: ReconcileVocabulary;
  personChecks?: string | undefined;
  scope: ScopeAssessment;
  integration: IntegrationReader;
}

interface VerifiedVerdict {
  verdict: EpicVerdict;
  meta: EpicAcceptanceMetaPayload;
  comment: DatedComment;
  url: string;
}

const NEXT_FOR: Record<EpicVerdict, string> = {
  ACCEPT: "close it with --close-accepted",
  "ACCEPT-WITH-FOLLOWUPS":
    "settle its follow-ups and close it with --settle-followups",
  REJECT: "make its main promise work and run /jig:accept-epic again",
};

/** The newest verdict, when it is a valid write-verified `want`; else a refusal naming the next step. */
function requireVerdict(
  read: AcceptanceRead,
  want: EpicVerdict,
): VerifiedVerdict {
  const key = read.epic.identifier;
  const { reading } = read;
  if (reading.status === "none")
    throw new EpicSweepError(
      `${key} has no acceptance verdict: run /jig:accept-epic ${key}`,
    );
  if (reading.status === "invalid")
    throw new EpicSweepError(
      `${key} has an invalid newest acceptance verdict (${reading.reason}): run /jig:accept-epic ${key} again`,
    );
  if (reading.verdict !== want)
    throw new EpicSweepError(
      `${key}'s newest acceptance verdict is ${reading.verdict}, not ${want}: ${NEXT_FOR[reading.verdict]}`,
    );
  if (reading.comment.url === undefined)
    throw new EpicSweepError(
      `${key}'s acceptance verdict comment has no link to confirm`,
    );
  return {
    verdict: reading.verdict,
    meta: reading.meta,
    comment: reading.comment,
    url: reading.comment.url,
  };
}

/** The verdict was recorded for the epic as it stands now. */
function staleProblems(
  meta: EpicAcceptanceMetaPayload,
  snapshot: AcceptanceSnapshot,
): string[] {
  const problems: string[] = [];
  if (meta.epicDescHash !== snapshot.epicDescHash)
    problems.push("the epic's description changed since the verdict");
  if (meta.childWatermark !== snapshot.childWatermark)
    problems.push("the epic's children changed since the verdict");
  return problems;
}

/** A clean `ACCEPT`'s metadata records nothing left to settle. */
function uncleanMeta(meta: EpicAcceptanceMetaPayload): string[] {
  const problems: string[] = [];
  const { children } = meta;
  if (children.open.length > 0)
    problems.push("the verdict records open children");
  if (children.personTails.length + children.ordinaryTails.length > 0)
    problems.push("the verdict records tails");
  if (meta.manualOps) problems.push("the verdict records an operator check");
  for (const entry of [meta.statusEntries.plan, meta.statusEntries.roadmap])
    if (entry?.present === true)
      problems.push(
        `the verdict records ${entry.path} "${entry.heading}" as present`,
      );
  return problems;
}

/** Every entry the verdict checked is still checked, at the same path and heading. */
function coveredEntries(
  meta: EpicAcceptanceMetaPayload,
  snapshot: AcceptanceSnapshot,
): string[] {
  const problems: string[] = [];
  for (const page of ["plan", "roadmap"] as const) {
    const recorded = meta.statusEntries[page];
    const fresh = snapshot.statusEntries[page];
    if (
      recorded !== null &&
      recorded !== undefined &&
      (fresh === null ||
        fresh.path !== recorded.path ||
        fresh.heading !== recorded.heading)
    )
      problems.push(
        `the verdict's ${page} entry (${recorded.path} "${recorded.heading}") is not the one checked now`,
      );
  }
  return problems;
}

function refuseWith(key: string, action: string, problems: string[]): void {
  if (problems.length > 0)
    throw new EpicSweepError(`${key} cannot ${action}: ${problems.join("; ")}`);
}

function remainderOf(scope: ScopeAssessment) {
  return scope.remainder.map(({ title, issue }) => {
    if (!issue)
      throw new EpicSweepError(
        `${scope.epic} still needs a linked backlog issue for "${title}"`,
      );
    return { title, issue };
  });
}

function binding(
  mode: ClosureMode,
  key: string,
  verdict: VerifiedVerdict,
  scope: ScopeAssessment,
  moves: Pick<
    ClosureBinding,
    "personTails" | "ordinaryTails" | "openChildren" | "operatorSteps"
  >,
): ClosureBinding {
  return {
    mode,
    epic: key,
    verdictUrl: verdict.url,
    scopeDigest: scopeDigest(scope),
    personTails: [...moves.personTails].sort((a, b) => a.localeCompare(b)),
    ordinaryTails: [...moves.ordinaryTails].sort((a, b) => a.localeCompare(b)),
    openChildren: [...moves.openChildren].sort((a, b) => a.localeCompare(b)),
    operatorSteps: moves.operatorSteps,
  };
}

/** Refuse unless the newest verdict is still the one the confirmation named. */
function sameVerdict(key: string, want: EpicVerdict, url: string) {
  return (comments: CommentFact[]) => {
    const reading = newestEpicAcceptance(comments, key);
    if (
      reading.status !== "valid" ||
      reading.verdict !== want ||
      reading.comment.url !== url
    )
      throw new TrackerRequestError(
        "invalid",
        `${key}'s newest acceptance verdict changed since the confirmation`,
      );
  };
}

function readFor(context: AcceptedContext, key: string) {
  return readAcceptance(context.tracker, key, {
    vocabulary: context.vocabulary,
    scope: context.scope,
    integration: context.integration,
  });
}

/** Whether the epic is already done; refuses one that was canceled or marked a duplicate. */
function alreadyDone(read: AcceptanceRead): boolean {
  const { type } = read.epic.state;
  if (type === "canceled" || type === "duplicate")
    throw new EpicSweepError(
      `${read.epic.identifier} is ${type}, not open: it closes on no verdict`,
    );
  return type === "completed";
}

/** Every reason a clean `ACCEPT` cannot close the epic as read now. */
function closeProblems(
  read: AcceptanceRead,
  verdict: VerifiedVerdict,
): string[] {
  return [
    ...staleProblems(verdict.meta, read.snapshot),
    ...uncleanMeta(verdict.meta),
    ...coveredEntries(verdict.meta, read.snapshot),
    ...verdictConflicts(read.snapshot, "ACCEPT"),
  ];
}

function scopeMatches(context: AcceptedContext, read: AcceptanceRead) {
  if (context.scope.epic !== read.epic.identifier.toUpperCase())
    throw new EpicSweepError(
      `the scope input names ${context.scope.epic}, not ${read.epic.identifier}`,
    );
}

/**
 * `--close-accepted`: without `replyUrl`, verify and print the confirmation a
 * person posts; with it, verify that confirmation and close the epic.
 */
export async function closeAccepted(
  context: AcceptedContext,
  key: string,
  replyUrl: string | undefined,
): Promise<Record<string, unknown>> {
  const { tracker, scope } = context;
  const mode: ClosureMode = "close-accepted";
  const read = await readFor(context, key);
  const epic = read.epic.identifier;
  if (alreadyDone(read))
    return { mode, epic, closed: false, alreadyClosed: true };
  scopeMatches(context, read);
  const verdict = requireVerdict(read, "ACCEPT");
  refuseWith(epic, "close", closeProblems(read, verdict));
  await validateSweepRemainder(tracker, read.epic, remainderOf(scope));
  const bound = binding(mode, epic, verdict, scope, {
    personTails: [],
    ordinaryTails: [],
    openChildren: [],
    operatorSteps: [],
  });
  const confirmation = confirmationLine(bound);
  const verdictOut = { verdict: verdict.verdict, url: verdict.url };
  if (replyUrl === undefined)
    return {
      mode,
      epic,
      verdict: verdictOut,
      binding: bound,
      confirmation,
      closed: false,
    };
  await readClosureConfirmation(tracker, replyUrl, {
    epic,
    verdict: verdict.comment,
    line: confirmation,
  });
  // Read everything again immediately before the write: a child added or
  // reopened, a label added or a newer verdict since the first read refuses.
  const again = await readFor(context, key);
  if (alreadyDone(again))
    return { mode, epic, closed: false, alreadyClosed: true };
  const current = requireVerdict(again, "ACCEPT");
  if (current.url !== verdict.url)
    throw new EpicSweepError(
      `${epic}'s newest acceptance verdict changed since the confirmation`,
    );
  refuseWith(epic, "close", closeProblems(again, current));
  await closeAcceptedEpic(tracker, {
    key: epic,
    verdictUrl: verdict.url,
    replyUrl,
  });
  return { mode, epic, verdict: verdictOut, closed: true };
}

/** The status-page entries still present, as a reader finds them. */
const leftoverNames = (snapshot: AcceptanceSnapshot) =>
  presentEntries(snapshot).map(({ path, heading }) => `${path} "${heading}"`);

const sorted = (keys: readonly string[]) =>
  JSON.stringify([...keys].sort((a, b) => a.localeCompare(b)));

/**
 * What changed under the epic while its follow-ups were moved out: the
 * children left must be exactly the reviewed ones that were not moved, so a
 * child added, reopened or finished meanwhile sends the epic back to review.
 */
function settledProblems(
  before: AcceptanceSnapshot,
  after: AcceptanceSnapshot,
  moved: ReadonlySet<string>,
  terminalTimestampsAvailable: boolean,
): string[] {
  const problems: string[] = [];
  const expected = childWatermark(
    before.childDetail.filter((child) => !moved.has(child.key)),
    { terminalTimestampsAvailable },
  );
  if (!expected.ok) throw new EpicSweepError(expected.failure.reason);
  if (after.epicDescHash !== before.epicDescHash)
    problems.push("the epic's description changed since the verdict");
  if (after.childWatermark !== expected.value)
    problems.push(
      "the epic's children changed while its follow-ups were moved: run /jig:accept-epic again",
    );
  if (after.manualOps !== before.manualOps)
    problems.push("the epic's operator check changed since the verdict");
  return problems;
}

/** Every reason an `ACCEPT-WITH-FOLLOWUPS` cannot settle and close the epic as read now. */
function settleProblems(
  tracker: AcceptedTracker,
  read: AcceptanceRead,
  verdict: VerifiedVerdict,
): string[] {
  const { snapshot, epic } = read;
  const problems = [
    ...staleProblems(verdict.meta, snapshot),
    ...verdictConflicts(snapshot, "ACCEPT-WITH-FOLLOWUPS"),
  ];
  const recorded = verdict.meta.children;
  if (
    (["personTails", "ordinaryTails", "open"] as const).some(
      (bucket) =>
        sorted(recorded[bucket]) !== sorted(snapshot.children[bucket]),
    )
  )
    problems.push(
      "the open children differ from the ones the verdict recorded",
    );
  if (snapshot.operatorChecklist === "unparsed")
    problems.push(
      "the epic owes an operator check its Operator Checklist cannot name",
    );
  if (tracker.stateName("done", epic.nativeType) === null)
    problems.push("it has no configured done state");
  return problems;
}

/**
 * `--settle-followups`: without `replyUrl`, verify and print the confirmation
 * a person posts; with it, move out the bound children, record the bound
 * operator steps and close the epic. The one confirmation covers both, since
 * the verdict already says the main promise works without what moves.
 */
export async function settleFollowups(
  context: AcceptedContext,
  key: string,
  replyUrl: string | undefined,
): Promise<Record<string, unknown>> {
  const { tracker, scope, vocabulary } = context;
  const mode: ClosureMode = "settle-followups";
  const want: EpicVerdict = "ACCEPT-WITH-FOLLOWUPS";
  const read = await readFor(context, key);
  const epic = read.epic.identifier;
  if (alreadyDone(read))
    return { mode, epic, closed: false, alreadyClosed: true };
  scopeMatches(context, read);
  const verdict = requireVerdict(read, want);
  const { snapshot } = read;
  refuseWith(epic, "close", settleProblems(tracker, read, verdict));
  const followUps = remainderOf(scope);
  await validateSweepRemainder(tracker, read.epic, followUps, {
    anyState: true,
  });
  const moves = {
    personTails: snapshot.children.personTails,
    ordinaryTails: snapshot.children.ordinaryTails,
    openChildren: snapshot.children.open,
    operatorSteps: snapshot.operatorSteps,
  };
  const bound = binding(mode, epic, verdict, scope, moves);
  const confirmation = confirmationLine(bound);
  const report = {
    mode,
    epic,
    verdict: { verdict: verdict.verdict, url: verdict.url },
    followUps,
    statusSource: snapshot.statusSource,
    statusLeftovers: leftoverNames(snapshot),
  };
  if (replyUrl === undefined)
    return { ...report, binding: bound, confirmation, closed: false };
  await readClosureConfirmation(tracker, replyUrl, {
    epic,
    verdict: verdict.comment,
    line: confirmation,
  });
  const apply = await prepareSweepTracker(tracker, {
    epic: read.epic,
    ...(context.personChecks === undefined
      ? {}
      : { personChecks: context.personChecks }),
    ...moves,
    replyUrl,
    close: false,
    authorize: sameVerdict(epic, want, verdict.url),
    classifyTail(child) {
      const kind = epicChildDisposition(child, vocabulary);
      if (kind === "person-check") return "person";
      if (kind === "extractable-tail") return "ordinary";
      return kind === "incomplete" ? "open" : null;
    },
  });
  await apply();
  // Read everything again immediately before the close, as `closeAccepted` does.
  const again = await readFor(context, key);
  if (alreadyDone(again))
    return { ...report, settled: moves, closed: false, alreadyClosed: true };
  sameVerdict(epic, want, verdict.url)(again.comments);
  const moved = new Set([
    ...moves.personTails,
    ...moves.ordinaryTails,
    ...moves.openChildren,
  ]);
  refuseWith(
    epic,
    "close",
    settledProblems(
      snapshot,
      again.snapshot,
      moved,
      tracker.terminalTimestamps === true,
    ),
  );
  const statusLeftovers = leftoverNames(again.snapshot);
  await closeAcceptedEpic(tracker, {
    key: epic,
    verdictUrl: verdict.url,
    replyUrl,
    statusLeftovers,
  });
  return { ...report, statusLeftovers, settled: moves, closed: true };
}
