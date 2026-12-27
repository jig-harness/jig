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
import { unsettledProposals } from "../../../shared/pickup/epic-proposals.ts";
import { beforeOwnMoves } from "./epic-settle-resume.ts";
import {
  assertStillConfirmed,
  moveToDone,
  prepareSweepTracker,
  readClosureConfirmation,
  readDestination,
  recordClosing,
  sameEpicScope,
  validateSweepRemainder,
} from "./epic-sweep-tracker.ts";
import {
  type CommentFact,
  type Issue,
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
  { identifier, title, labels, state }: AcceptanceRead["epic"],
  verdict: VerifiedVerdict,
  scope: ScopeAssessment,
  moves: Pick<
    ClosureBinding,
    | "personTails"
    | "ordinaryTails"
    | "openChildren"
    | "operatorSteps"
    | "personChecks"
  >,
): ClosureBinding {
  return {
    mode,
    epic: identifier,
    verdictUrl: verdict.url,
    epicTitle: title,
    epicLabels: [...labels].sort((a, b) => a.localeCompare(b)),
    epicState: `${state.type} ${state.name}`,
    scopeDigest: scopeDigest(scope),
    personTails: [...moves.personTails].sort((a, b) => a.localeCompare(b)),
    ordinaryTails: [...moves.ordinaryTails].sort((a, b) => a.localeCompare(b)),
    openChildren: [...moves.openChildren].sort((a, b) => a.localeCompare(b)),
    operatorSteps: moves.operatorSteps,
    personChecks: moves.personChecks,
  };
}

/**
 * Refuse unless the newest verdict and the person's confirmation of it both
 * still stand. Checked on the first comments read after the confirmation and
 * again before every write.
 */
function stillAuthorized(
  key: string,
  verdict: VerifiedVerdict,
  reply: CommentFact,
  line: string,
) {
  return (comments: CommentFact[]) => {
    const reading = newestEpicAcceptance(comments, key);
    if (
      reading.status !== "valid" ||
      reading.verdict !== verdict.verdict ||
      reading.comment.url !== verdict.url
    )
      throw new TrackerRequestError(
        "invalid",
        `${key}'s newest acceptance verdict changed since the confirmation`,
      );
    assertStillConfirmed(comments, reply.url, {
      verdict: verdict.comment,
      line,
    });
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

/**
 * Close the epic on its confirmed verdict: read everything, record why it
 * closes, read everything again, and move it to done. `check` refuses what no
 * longer fits, on a read that `done` marks when someone else closed the epic;
 * false when that happened. The tracker has no lock: a change between the
 * last read and the write behind it is not seen, and two runs at once can
 * each write.
 */
async function closeOnVerdict(
  context: AcceptedContext,
  input: {
    key: string;
    verdictUrl: string;
    replyUrl: string;
    authorize: (comments: CommentFact[]) => void;
    checkFollowUps: () => Promise<void>;
    check: (again: AcceptanceRead, done: boolean) => void;
    notes: (again: AcceptanceRead) => string[];
  },
): Promise<{ closed: boolean; last: AcceptanceRead }> {
  const { tracker } = context;
  const { key } = input;
  const readAgain = async () => {
    await input.checkFollowUps();
    const last = await readFor(context, key);
    const done = alreadyDone(last);
    input.authorize(last.comments);
    input.check(last, done);
    return { last, done };
  };
  const first = await readAgain();
  if (first.done) return { closed: false, last: first.last };
  await recordClosing(tracker, first.last.comments, {
    ...input,
    notes: input.notes(first.last),
  });
  const { last, done } = await readAgain();
  if (done) return { closed: false, last };
  // The status pages and comments were read after the epic and its children.
  const now = await tracker.getIssue(key);
  if (
    now === null ||
    !sameEpicScope(last.epic, now) ||
    childStates(now) !== childStates(last.epic)
  )
    throw new EpicSweepError(`${key} changed just before it closed`);
  await moveToDone(tracker, key);
  return { closed: true, last };
}

const childStates = ({ children }: Pick<Issue, "children">) =>
  sorted(children.map((child) => `${child.identifier} ${child.state.type}`));

/** Every reason a clean `ACCEPT` cannot close the epic as read now. */
function closeProblems(
  read: AcceptanceRead,
  verdict: VerifiedVerdict,
  scope: ScopeAssessment,
): string[] {
  return [
    ...unsettledProposals("ACCEPT", verdict.comment.body, scope),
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
  refuseWith(epic, "close", closeProblems(read, verdict, scope));
  const checkFollowUps = () =>
    validateSweepRemainder(tracker, read.epic, remainderOf(scope));
  await checkFollowUps();
  const bound = binding(mode, read.epic, verdict, scope, {
    personTails: [],
    ordinaryTails: [],
    openChildren: [],
    operatorSteps: [],
    personChecks: null,
  });
  const confirmation = confirmationLine(bound);
  const report = {
    mode,
    epic,
    verdict: { verdict: verdict.verdict, url: verdict.url },
    declined: scope.declined ?? [],
  };
  if (replyUrl === undefined)
    return { ...report, binding: bound, confirmation, closed: false };
  const reply = await readClosureConfirmation(tracker, replyUrl, {
    epic,
    verdict: verdict.comment,
    line: confirmation,
  });
  const { closed } = await closeOnVerdict(context, {
    key: epic,
    verdictUrl: verdict.url,
    replyUrl,
    authorize: stillAuthorized(epic, verdict, reply, confirmation),
    checkFollowUps,
    check(again, done) {
      if (done) return;
      refuseWith(epic, "close", [
        ...closeProblems(again, verdict, scope),
        ...scopeProblems(read, again),
      ]);
    },
    notes: () => [],
  });
  return { ...report, closed, ...(closed ? {} : { alreadyClosed: true }) };
}

/** The status-page entries still present, as a reader finds them. */
const leftoverNames = (snapshot: AcceptanceSnapshot) =>
  presentEntries(snapshot).map(({ path, heading }) => `${path} "${heading}"`);

/** The children that left the epic, for its closing comment. */
function movedNotes(
  moves: Pick<ClosureBinding, "personTails" | "ordinaryTails" | "openChildren">,
  destination: Issue | null,
): string[] {
  const out = [...moves.ordinaryTails, ...moves.openChildren];
  return [
    ...(moves.personTails.length === 0 || destination === null
      ? []
      : [
          `Moved to the standing person-checks list ${destination.identifier}: ${moves.personTails.join(", ")}.`,
        ]),
    ...(out.length === 0 ? [] : [`Moved out of the epic: ${out.join(", ")}.`]),
  ];
}

/** What the closing comment says about the status pages, which never block. */
function statusNotes(snapshot: AcceptanceSnapshot): string[] {
  const leftovers = leftoverNames(snapshot);
  return [
    ...(leftovers.length === 0
      ? []
      : [`Status-page entries still to remove: ${leftovers.join(", ")}.`]),
    ...(snapshot.statusSource === "ambiguous"
      ? [
          "The epic mentions a status page without naming its own entry, so none was checked: look for one still to remove.",
        ]
      : []),
  ];
}

const sorted = (keys: readonly string[]) =>
  JSON.stringify([...keys].sort((a, b) => a.localeCompare(b)));

/**
 * What changed on the epic itself since the confirmed read. `closed` compares
 * an epic someone else moved to done meanwhile, whose state alone may differ.
 */
function scopeProblems(
  before: AcceptanceRead,
  after: AcceptanceRead,
  closed = false,
): string[] {
  const current = closed
    ? { ...after.epic, state: before.epic.state }
    : after.epic;
  return sameEpicScope(before.epic, current)
    ? []
    : [
        "the epic changed since the confirmation (its title, description, labels, state or a finished child)",
      ];
}

/**
 * What changed under the epic while its follow-ups were moved out: the
 * children left must be exactly the reviewed ones that were not moved, so a
 * child added, reopened or finished meanwhile sends the epic back to review.
 */
function movedProblems(
  reviewed: AcceptanceSnapshot,
  after: AcceptanceSnapshot,
  moved: ReadonlySet<string>,
  terminalTimestampsAvailable: boolean,
): string[] {
  const expected = childWatermark(
    reviewed.childDetail.filter((child) => !moved.has(child.key)),
    { terminalTimestampsAvailable },
  );
  if (!expected.ok) throw new EpicSweepError(expected.failure.reason);
  return after.childWatermark === expected.value
    ? []
    : [
        "the epic's children changed while its follow-ups were moved: run /jig:accept-epic again",
      ];
}

/** Every reason an `ACCEPT-WITH-FOLLOWUPS` cannot settle and close the epic as read now. */
function settleProblems(
  { tracker, scope }: AcceptedContext,
  epic: AcceptanceRead["epic"],
  snapshot: AcceptanceSnapshot,
  verdict: VerifiedVerdict,
): string[] {
  const problems = staleProblems(verdict.meta, snapshot);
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
  problems.push(
    ...unsettledProposals(verdict.verdict, verdict.comment.body, scope),
  );
  return problems;
}

/** The epic as the verdict saw it, whatever an interrupted run of this confirmation already moved. */
function reviewedSnapshot(
  { tracker, personChecks }: AcceptedContext,
  read: AcceptanceRead,
  verdict: VerifiedVerdict,
  replyUrl: string | undefined,
): Promise<AcceptanceSnapshot> {
  if (replyUrl === undefined) return Promise.resolve(read.snapshot);
  const { children } = verdict.meta;
  return beforeOwnMoves(tracker, read, children, replyUrl, () =>
    readDestination(tracker, {
      epic: read.epic,
      personChecks,
      personTails: children.personTails,
      ordinaryTails: children.ordinaryTails,
      openChildren: children.open,
      operatorSteps: [],
    }),
  );
}

/**
 * `--settle-followups`: without `replyUrl`, verify and print the confirmation
 * a person posts; with it, move out the bound children, record the bound
 * operator steps and close the epic. The one confirmation covers both, since
 * the verdict already says the main promise works without what moves. A run
 * that was interrupted is finished by repeating it with the same `replyUrl`.
 */
export async function settleFollowups(
  context: AcceptedContext,
  key: string,
  replyUrl: string | undefined,
): Promise<Record<string, unknown>> {
  const { tracker, scope, vocabulary, personChecks } = context;
  const mode: ClosureMode = "settle-followups";
  const read = await readFor(context, key);
  const epic = read.epic.identifier;
  if (alreadyDone(read))
    return { mode, epic, closed: false, alreadyClosed: true };
  scopeMatches(context, read);
  const verdict = requireVerdict(read, "ACCEPT-WITH-FOLLOWUPS");
  const snapshot = await reviewedSnapshot(context, read, verdict, replyUrl);
  refuseWith(
    epic,
    "close",
    settleProblems(context, read.epic, snapshot, verdict),
  );
  const followUps = remainderOf(scope);
  const checkFollowUps = () =>
    validateSweepRemainder(tracker, read.epic, followUps, { anyState: true });
  await checkFollowUps();
  const moves = {
    personTails: snapshot.children.personTails,
    ordinaryTails: snapshot.children.ordinaryTails,
    openChildren: snapshot.children.open,
    operatorSteps: snapshot.operatorSteps,
  };
  const destination = await readDestination(tracker, {
    epic: read.epic,
    personChecks,
    ...moves,
  });
  const bound = binding(mode, read.epic, verdict, scope, {
    ...moves,
    personChecks: destination?.identifier ?? null,
  });
  const confirmation = confirmationLine(bound);
  const report = {
    mode,
    epic,
    verdict: { verdict: verdict.verdict, url: verdict.url },
    followUps,
    declined: scope.declined ?? [],
    statusSource: snapshot.statusSource,
    statusLeftovers: leftoverNames(snapshot),
  };
  if (replyUrl === undefined)
    return { ...report, binding: bound, confirmation, closed: false };
  const reply = await readClosureConfirmation(tracker, replyUrl, {
    epic,
    verdict: verdict.comment,
    line: confirmation,
  });
  const authorize = stillAuthorized(epic, verdict, reply, confirmation);
  const apply = await prepareSweepTracker(tracker, {
    epic: read.epic,
    personChecks,
    ...moves,
    replyUrl,
    close: false,
    authorize,
    confirmedStates: new Map(
      snapshot.childDetail.map(({ key: child, stateType }) => [
        child,
        stateType,
      ]),
    ),
    classifyTail(child) {
      const kind = epicChildDisposition(child, vocabulary);
      if (kind === "person-check") return "person";
      if (kind === "extractable-tail") return "ordinary";
      return kind === "incomplete" ? "open" : null;
    },
  });
  await apply();
  const moved = new Set([
    ...moves.personTails,
    ...moves.ordinaryTails,
    ...moves.openChildren,
  ]);
  const { closed, last } = await closeOnVerdict(context, {
    key: epic,
    verdictUrl: verdict.url,
    replyUrl,
    authorize,
    checkFollowUps,
    check(again, done) {
      refuseWith(
        epic,
        done
          ? "be reported as settled, though someone else closed it meanwhile"
          : "close",
        [
          ...movedProblems(
            snapshot,
            again.snapshot,
            moved,
            tracker.terminalTimestamps === true,
          ),
          ...scopeProblems(read, again, done),
        ],
      );
    },
    notes: (again) => [
      ...movedNotes(moves, destination),
      ...statusNotes(again.snapshot),
    ],
  });
  return {
    ...report,
    statusLeftovers: leftoverNames(last.snapshot),
    settled: moves,
    closed,
    ...(closed ? {} : { alreadyClosed: true }),
  };
}
