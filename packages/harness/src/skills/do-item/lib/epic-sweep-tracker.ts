/** Governed tracker reads and writes for the on-demand epic closure sweep. */
import { createHash } from "node:crypto";
import {
  EPIC_WAIVER_MARKER,
  epicClosingMarker,
  hasEpicWaiver,
  newestEpicVerdict,
} from "../../../shared/epic-closure.ts";
import { parseMs } from "../../../../../../plugin/shared/time.ts";
import { sweepMarkerOnLastLine } from "../../../shared/pickup/epic-sweep-plan.ts";
import {
  numberKeys,
  teamKeys,
} from "../../../../../../plugin/shared/tracker/keys.ts";
import {
  CLOSED_STATE_TYPES,
  type CommentFact,
  type Issue,
  type Tracker,
  TrackerRequestError,
} from "../../../../../../plugin/shared/tracker/port.ts";

function isClosed(state: Issue["state"]): boolean {
  return CLOSED_STATE_TYPES.some((kind) => kind === state.type);
}

function isAbandoned(state: Issue["state"]): boolean {
  return isClosed(state) && state.type !== "completed";
}

export async function listSweepEpics(
  tracker: Pick<Tracker, "labelledIssues">,
  epicLabel: string,
): Promise<string[]> {
  // The tracker expands a read by the epic label to the configured native types.
  const issues = await tracker.labelledIssues(epicLabel);
  return issues
    .filter(
      ({ stateType }) => !CLOSED_STATE_TYPES.some((kind) => kind === stateType),
    )
    .map(({ identifier }) => identifier);
}

export async function readSweepEpic(
  tracker: Pick<Tracker, "getIssue">,
  key: string,
) {
  const epic = await tracker.getIssue(key);
  if (!epic?.isEpic)
    throw new TrackerRequestError(
      "invalid",
      `${key} is no longer a readable epic`,
    );
  return { epic, children: epic.children };
}

type CommentTracker = Pick<Tracker, "adapter" | "team" | "issueComments">;

function issueForReply(tracker: CommentTracker, url: URL): string | null {
  if (tracker.adapter === "github") {
    const parts = /^\/([^/]+\/[^/]+)\/issues\/([1-9]\d*)$/.exec(url.pathname);
    return parts?.[1]?.toLowerCase() === tracker.team.toLowerCase() &&
      /^#issuecomment-[1-9]\d*$/.test(url.hash)
      ? `#${parts[2]}`
      : null;
  }
  const key =
    tracker.adapter === "jira"
      ? /^\/browse\/([^/]+)$/.exec(url.pathname)?.[1]
      : /\/issue\/([^/]+)(?:\/|$)/.exec(url.pathname)?.[1];
  return key === undefined ? null : teamKeys(tracker.team).normalize(key);
}

function trustedReply(comment: CommentFact): boolean {
  return (
    comment.trusted &&
    comment.unverifiedAuthority !== true &&
    comment.authorRepositoryWriter !== false &&
    // An unreadable write permission is not a verified one, so the reply
    // carries no authority to authorize the sweep, as a verdict does not.
    comment.authorRepositoryWriter !== null &&
    comment.author != null &&
    !comment.author.name.toLowerCase().endsWith("[bot]")
  );
}

function invalid(message: string): TrackerRequestError {
  return new TrackerRequestError("invalid", message);
}

/** The moment a comment was posted and the moment its current text took effect. */
function commentTimes(comment: CommentFact): {
  created: number;
  effectiveAt: number;
} | null {
  const created = parseMs(comment.createdAt);
  const effectiveAt = parseMs(comment.editedAt ?? comment.createdAt);
  return Number.isFinite(created) &&
    Number.isFinite(effectiveAt) &&
    effectiveAt >= created
    ? { created, effectiveAt }
    : null;
}

type Proposal = { body: string; effectiveAt: number; marker: string };

/** The proposals visible before the acceptance, each in the form the person read. */
function precedingProposals(
  comments: CommentFact[],
  acceptedAt: number,
): Proposal[] {
  const preceding: Proposal[] = [];
  for (const comment of comments) {
    const marker = comment.trusted && sweepMarkerOnLastLine(comment.body);
    if (!marker) continue;
    const times = commentTimes(comment);
    if (times === null)
      throw invalid(
        `Cannot establish the proposal's time relative to the reply (${comment.url ?? comment.id})`,
      );
    const { created, effectiveAt } = times;
    // A proposal that was already visible when the person accepted cannot be
    // silently ignored when an edit changes it afterwards. A genuinely later
    // proposal, however, is outside that authorization.
    if (created < acceptedAt && effectiveAt >= acceptedAt)
      throw invalid(
        `Proposal changed after the reply (${comment.url ?? comment.id})`,
      );
    if (created < acceptedAt)
      preceding.push({ body: comment.body, effectiveAt, marker });
  }
  return preceding.sort((left, right) => left.effectiveAt - right.effectiveAt);
}

/** The trusted person's reply a comment URL names, with the comments around it. */
async function readTrustedReply(tracker: CommentTracker, replyUrl: string) {
  const url = URL.parse(replyUrl);
  const key =
    url?.protocol === "https:" && !url.username && !url.password
      ? issueForReply(tracker, url)
      : null;
  if (url === null || key === null)
    throw invalid(
      "supply a tracker comment URL on an issue in this repository",
    );
  const { comments } = await tracker.issueComments(key);
  const reply = comments.find((comment) => comment.url === url.href);
  if (reply === undefined || !trustedReply(reply))
    throw invalid("the comment URL must name a trusted person's tracker reply");
  return { key, reply, comments };
}

/** Resolve the actual tracker reply, never the caller's transcription of it. */
export async function readSweepReply(
  tracker: CommentTracker,
  replyUrl: string,
) {
  const { reply, comments } = await readTrustedReply(tracker, replyUrl);
  // An edited answer is new authorization at its edit time. A proposal
  // edited after that authorization could now describe a different sweep.
  const acceptance = commentTimes(reply);
  if (acceptance === null)
    throw invalid("the tracker reply has no readable acceptance time");
  const preceding = precedingProposals(comments, acceptance.effectiveAt);
  const latest = preceding.at(-1);
  if (
    latest &&
    preceding.some(
      ({ effectiveAt, marker }) =>
        effectiveAt === latest.effectiveAt && marker !== latest.marker,
    )
  )
    throw invalid("Multiple latest proposals have the same tracker time");
  return {
    body: reply.body,
    precedingBodies: preceding.map(({ body }) => body),
  };
}

/**
 * Verify a person's confirmation of a verdict-backed closure: an unedited
 * reply by a trusted person on the epic itself, posted after the verdict
 * comment, whose last line is exactly the confirmation line that binds the
 * scope input, the verdict and what the closure moves. Under a shared login
 * this is process evidence, not proof of a person (plan item 40).
 */
export async function readClosureConfirmation(
  tracker: CommentTracker,
  replyUrl: string,
  expected: ExpectedConfirmation & { epic: string },
): Promise<CommentFact> {
  const { key, reply } = await readTrustedReply(tracker, replyUrl);
  if (key !== expected.epic)
    throw invalid(`the confirmation must be a reply on ${expected.epic}`);
  assertConfirms(reply, expected);
  return reply;
}

interface ExpectedConfirmation {
  verdict: { url?: string | undefined; createdAt: string };
  line: string;
}

/** Refuse unless the confirmation read earlier still authorizes the closure in these fresh comments. */
export function assertStillConfirmed(
  comments: readonly CommentFact[],
  replyUrl: string | undefined,
  expected: ExpectedConfirmation,
): void {
  const reply = comments.find((comment) => comment.url === replyUrl);
  if (replyUrl === undefined || reply === undefined || !trustedReply(reply))
    throw invalid(
      "the confirmation was removed or its author is no longer trusted",
    );
  assertConfirms(reply, expected);
}

function assertConfirms(reply: CommentFact, expected: ExpectedConfirmation) {
  if (reply.url === expected.verdict.url)
    throw invalid("the confirmation must be a reply, not the verdict comment");
  if (reply.editedAt !== undefined && reply.editedAt !== null)
    throw invalid("the confirmation was edited; post a fresh one");
  const posted = parseMs(reply.createdAt);
  const verdictAt = parseMs(expected.verdict.createdAt);
  if (
    !Number.isFinite(posted) ||
    !Number.isFinite(verdictAt) ||
    posted <= verdictAt
  )
    throw invalid("the confirmation must be posted after the verdict comment");
  const last = reply.body.trimEnd().split("\n").at(-1)?.trim();
  if (last !== expected.line)
    throw invalid(
      `the confirmation's last line must be exactly: ${expected.line}`,
    );
}

function localKey(tracker: Pick<Tracker, "adapter" | "team">, key: string) {
  return tracker.adapter === "github"
    ? numberKeys(tracker.team).normalize(key)
    : teamKeys(tracker.team).normalize(key);
}

const fold = (name: string) => name.trim().toLowerCase();

type RemainderTracker = Pick<
  Tracker,
  "adapter" | "team" | "getIssue" | "stateName" | "listRelations"
>;

/**
 * The sweep checks work the coordinator already refiled. A waiver's remainder
 * must wait in the backlog. An accepting verdict's follow-ups (`anyState`) may
 * be a serious bug someone already started or fixed, so only an abandoned one
 * is refused.
 */
export async function validateSweepRemainder(
  tracker: RemainderTracker,
  epic: Issue,
  remainder: readonly { title: string; issue: string }[],
  { anyState = false }: { anyState?: boolean } = {},
): Promise<void> {
  const seen = new Set<string>();
  const usable = (issue: Issue) =>
    anyState
      ? !isAbandoned(issue.state)
      : !isClosed(issue.state) && isInBacklog(tracker, issue);
  const wanted = anyState ? "an issue that was not canceled" : "in backlog";
  for (const { title, issue: raw } of remainder) {
    const key = localKey(tracker, raw);
    if (key === null || key === epic.identifier || seen.has(key))
      throw new TrackerRequestError(
        "invalid",
        `${raw} must name a distinct backlog issue in this repository`,
      );
    seen.add(key);
    const issue = await tracker.getIssue(key);
    if (
      issue === null ||
      issue.isEpic ||
      issue.parent?.identifier === epic.identifier ||
      !usable(issue)
    )
      throw new TrackerRequestError(
        "invalid",
        `${key} must be ${wanted} outside ${epic.identifier}`,
      );
    if (issue.title.trim() !== title.trim())
      throw new TrackerRequestError(
        "invalid",
        `${key} must match the approved remainder title "${title}"`,
      );
    if (!(await isRelated(tracker, key, epic.identifier)))
      throw new TrackerRequestError(
        "invalid",
        `${key} must be related to ${epic.identifier}`,
      );
  }
}

async function isRelated(
  tracker: Pick<Tracker, "listRelations">,
  key: string,
  other: string,
): Promise<boolean> {
  return (await tracker.listRelations(key)).some(
    (relation) => relation.type === "related" && relation.issue === other,
  );
}

/** Why an open child leaves the epic, which decides where it goes. */
type TailKind = "person" | "ordinary" | "open";

/** What a closure moves out of the epic. */
interface MovedOut {
  personTails: readonly string[];
  ordinaryTails: readonly string[];
  /** Open ordinary children an accepting verdict moves out. */
  openChildren?: readonly string[];
  operatorSteps: readonly string[];
}

interface SweepTrackerInput extends MovedOut {
  epic: Issue;
  personChecks?: string | undefined;
  replyUrl: string;
  classifyTail?: (child: Issue) => TailKind | null;
  /**
   * False moves the children and operator steps and leaves the closing to the
   * caller, which closes on its verdict (`--settle-followups`); the default
   * closes the epic under a waiver.
   */
  close?: boolean;
  /** A further check of the epic's comments before each write; throws to refuse. */
  authorize?: (comments: CommentFact[]) => void;
  /** Each child's state type as confirmed; a child in another state is not moved. */
  confirmedStates?: ReadonlyMap<string, string>;
}

type SweepTracker = RemainderTracker &
  Pick<
    Tracker,
    "issueComments" | "postComment" | "relate" | "updateIssue" | "transition"
  >;

/** The marker of a comment written on this confirmation, about an epic and a child's state where it names them. */
export function confirmationMarker(replyUrl: string, ...about: string[]) {
  const digest = createHash("sha256").update(replyUrl).digest("hex");
  return epicClosingMarker(digest, ...about);
}

/** Whether a writer's comment carries the marker, whatever else its text says by now. */
export const carriesMarker = (comment: CommentFact, marker: string) =>
  comment.trusted &&
  comment.body.split("\n").some((line) => line.trim().startsWith(marker));

/** Post a comment unless the issue has its marker or `check`, run directly before the write, answers null. */
async function postOnce(
  tracker: SweepTracker,
  key: string,
  body: string,
  marker: string,
  check: () => Promise<unknown>,
) {
  const { comments } = await tracker.issueComments(key);
  if (comments.some((comment) => carriesMarker(comment, marker))) return;
  if ((await check()) !== null)
    await tracker.postComment(key, `${body}\n\n${marker}`);
}

function epicRef(epic: Issue): string {
  return epic.url === null ? epic.identifier : `<${epic.url}>`;
}

/** `closing` is true only where the sweep itself closes, under a waiver. */
async function assertAuthorized(
  tracker: SweepTracker,
  key: string,
  closing: boolean,
  authorize?: (comments: CommentFact[]) => void,
) {
  const { comments } = await tracker.issueComments(key);
  const verdict = newestEpicVerdict(comments, key);
  if (verdict === "REJECT")
    throw new TrackerRequestError(
      "invalid",
      `${key} has a rejecting acceptance verdict`,
    );
  if (verdict === "invalid")
    throw new TrackerRequestError(
      "invalid",
      `${key} has an invalid newest acceptance verdict`,
    );
  // The waiver is for epics no review judged; a verdict closes through its
  // own mode, which checks that it still describes the epic.
  if (closing && verdict !== null) {
    const next =
      verdict === "ACCEPT"
        ? "close it with --close-accepted"
        : "settle and close it with --settle-followups";
    throw new TrackerRequestError(
      "invalid",
      `${key} has an ${verdict} verdict; ${next}`,
    );
  }
  authorize?.(comments);
  return comments;
}

function assertTailKind(
  input: SweepTrackerInput,
  issue: Issue,
  kind: TailKind,
) {
  if (input.classifyTail !== undefined && input.classifyTail(issue) !== kind)
    throw new TrackerRequestError(
      "invalid",
      `approved tail ${issue.identifier} changed kind`,
    );
}

function isInBacklog(
  tracker: Pick<Tracker, "stateName">,
  issue: Issue,
): boolean {
  const backlog = tracker.stateName("backlog", issue.nativeType);
  return backlog !== null && fold(issue.state.name) === fold(backlog);
}

/**
 * Whether a child moved out still has to enter the backlog. A person check
 * keeps its state under the standing list. On an accepting verdict a child
 * someone already started keeps its state, so the work under way is not
 * reset; a waiver sends every ordinary tail to the backlog.
 */
function owesBacklog(
  tracker: SweepTracker,
  input: Pick<SweepTrackerInput, "close">,
  issue: Issue,
  kind: TailKind,
): boolean {
  if (kind === "person") return false;
  if (input.close === false && issue.state.type === "started") return false;
  return !isInBacklog(tracker, issue);
}

/**
 * A settlement moves a child only in the state the person confirmed. One
 * already outside the epic may also be in the backlog, where the settlement
 * puts work nobody started. The comment on a moved child says which state was
 * confirmed; only the child itself shows that it stands where it should.
 */
function assertConfirmedState(plan: SweepPlan, issue: Issue, kind: TailKind) {
  const { tracker, input, key } = plan;
  const confirmed = input.confirmedStates?.get(issue.identifier);
  if (confirmed === undefined || issue.state.type === confirmed) return;
  if (
    issue.parent?.identifier !== key &&
    kind !== "person" &&
    confirmed !== "started" &&
    isInBacklog(tracker, issue)
  )
    return;
  throw refuse(
    `approved tail ${issue.identifier} changed state since the confirmation: run /jig:accept-epic again`,
  );
}

/** The scope and already settled children still match the preflight read. */
export function sameEpicScope(before: Issue, current: Issue): boolean {
  if (
    !current.isEpic ||
    current.title !== before.title ||
    current.description !== before.description ||
    current.state.type !== before.state.type ||
    fold(current.state.name) !== fold(before.state.name)
  )
    return false;
  const labels = new Set(current.labels.map(fold));
  if (
    labels.size !== new Set(before.labels.map(fold)).size ||
    before.labels.some((label) => !labels.has(fold(label)))
  )
    return false;
  const states = new Map(
    current.children.map((child) => [child.identifier, child.state.type]),
  );
  return before.children.every(
    (child) =>
      !isClosed(child.state) ||
      states.get(child.identifier) === child.state.type,
  );
}

interface Move {
  child: string;
  kind: TailKind;
  parent: string | null;
}

interface SweepPlan {
  tracker: SweepTracker;
  input: SweepTrackerInput;
  key: string;
  tails: Map<string, TailKind>;
  destination: Issue | null;
}

function refuse(message: string): TrackerRequestError {
  return new TrackerRequestError("invalid", message);
}

/** The children the person approved moving out, each with its kind. */
function approvedTails(
  input: MovedOut & Pick<SweepTrackerInput, "epic">,
): Map<string, TailKind> {
  const approved = [
    ...input.personTails.map((child) => [child, "person"] as const),
    ...input.ordinaryTails.map((child) => [child, "ordinary"] as const),
    ...(input.openChildren ?? []).map((child) => [child, "open"] as const),
  ];
  const tails = new Map<string, TailKind>(approved);
  if (tails.size !== approved.length)
    throw refuse(`${input.epic.identifier} has duplicate approved tails`);
  return tails;
}

/** The standing person-checks issue, read when the sweep has something to hand it. */
export async function readDestination(
  tracker: Pick<Tracker, "adapter" | "team" | "getIssue">,
  input: MovedOut & Pick<SweepTrackerInput, "epic" | "personChecks">,
): Promise<Issue | null> {
  if (input.personTails.length === 0 && input.operatorSteps.length === 0)
    return null;
  const tails = approvedTails(input);
  const key = input.epic.identifier;
  const destinationKey = localKey(tracker, input.personChecks ?? "");
  if (destinationKey === null)
    throw refuse(
      "set issue_tracker.person_checks to the standing open issue's key",
    );
  const destination = await tracker.getIssue(destinationKey);
  if (
    destination === null ||
    isClosed(destination.state) ||
    destination.identifier === key ||
    destination.parent?.identifier === key ||
    tails.has(destination.identifier)
  )
    throw refuse(
      "issue_tracker.person_checks must name an open issue outside the epic",
    );
  return destination;
}

/** Whether an approved tail still sits where the proposal found it. */
async function assertTailPlace(
  tracker: SweepTracker,
  issue: Issue,
  key: string,
  parent: string | null,
) {
  const current = issue.parent?.identifier ?? null;
  if (
    current !== key &&
    (current !== parent || !(await isRelated(tracker, issue.identifier, key)))
  )
    throw refuse(
      `approved tail ${issue.identifier} moved without the expected link or destination`,
    );
}

/** Check each approved tail and list the ones that still have to move. */
async function planMoves(plan: SweepPlan): Promise<Move[]> {
  const { tracker, input, key, tails, destination } = plan;
  const moves: Move[] = [];
  for (const [child, kind] of tails) {
    const issue = await tracker.getIssue(child);
    if (issue === null) throw refuse(`approved tail ${child} is unreadable`);
    const parent = kind === "person" ? (destination?.identifier ?? null) : null;
    await assertTailPlace(tracker, issue, key, parent);
    assertConfirmedState(plan, issue, kind);
    if (isClosed(issue.state)) continue;
    assertTailKind(input, issue, kind);
    if (
      issue.parent?.identifier === key ||
      owesBacklog(tracker, input, issue, kind)
    )
      moves.push({ child, kind, parent });
  }
  return moves;
}

/** The epic is still the one proposed, and only approved tails remain open. */
async function assertEpicUnchanged(plan: SweepPlan): Promise<"done" | "open"> {
  const { tracker, input, key, tails } = plan;
  const before = await tracker.getIssue(key);
  if (before === null || !before.isEpic)
    throw refuse(`${key} is no longer a readable epic`);
  if (before.state.type === "completed") return "done";
  if (
    isClosed(before.state) ||
    !sameEpicScope(input.epic, before) ||
    before.children.some(
      (child) => !isClosed(child.state) && !tails.has(child.identifier),
    )
  )
    throw refuse(`${key} changed since its closure proposal`);
  return "open";
}

async function assertDestinationOpen(plan: SweepPlan) {
  const { tracker, key, destination } = plan;
  if (destination === null) return;
  const current = await tracker.getIssue(destination.identifier);
  if (
    current === null ||
    isClosed(current.state) ||
    current.parent?.identifier === key
  )
    throw refuse(
      "issue_tracker.person_checks must still name an open issue outside the epic",
    );
}

async function postOperatorSteps(plan: SweepPlan) {
  const { tracker, input, key, destination } = plan;
  if (destination === null || input.operatorSteps.length === 0) return;
  const steps = input.operatorSteps.map(
    (step) => `- [ ] ${step.replace(/\s+/g, " ")}`,
  );
  await postOnce(
    tracker,
    destination.identifier,
    [`Operator checks from epic ${epicRef(input.epic)}.`, "", ...steps].join(
      "\n",
    ),
    confirmationMarker(input.replyUrl, key),
    async () => {
      await assertDestinationOpen(plan);
      await authorized(plan);
    },
  );
}

/**
 * The comment a moved child carries. On an accepting verdict it also names the
 * confirmation and the state the child had; a repeat of an interrupted
 * settlement reads both from its marker (`epic-settle-resume.ts`).
 */
function moveNote(input: {
  epic: Issue;
  destination: Issue | null;
  settled?: { replyUrl: string; stateType: string };
}): string {
  const { destination, settled } = input;
  const movedTo =
    destination === null
      ? ""
      : ` to the standing person-checks list ${epicRef(destination)}`;
  const note = `Moved from epic ${epicRef(input.epic)}${movedTo} during its closure sweep.`;
  return settled === undefined
    ? note
    : `${note} Confirmed in <${settled.replyUrl}>; its state was ${settled.stateType}.`;
}

/** Write the comment of a child that leaves, once for this confirmation. */
function postMoveNote(
  { tracker, input, key, destination }: SweepPlan,
  issue: Issue,
  kind: TailKind,
  check: () => Promise<unknown>,
) {
  const { epic, replyUrl } = input;
  const stateType = issue.state.type;
  const settles = input.close === false;
  const note = moveNote({
    epic,
    destination: kind === "person" ? destination : null,
    ...(settles ? { settled: { replyUrl, stateType } } : {}),
  });
  const about = settles ? [key, stateType] : [key];
  const marker = confirmationMarker(replyUrl, ...about);
  return postOnce(tracker, issue.identifier, note, marker, check);
}

/**
 * Move one child out, reading the authorization and the child again directly
 * before each write: a rejection or a withdrawn confirmation may say the epic
 * still needs it.
 */
async function applyMove(plan: SweepPlan, { child, kind, parent }: Move) {
  const { tracker, input, key } = plan;
  /** The child, still approved and under `place`; null once it is closed. */
  const ready = async (place?: string | null): Promise<Issue | null> => {
    await authorized(plan);
    const issue = await tracker.getIssue(child);
    const under = issue?.parent?.identifier ?? null;
    const places = place === undefined ? [key, parent] : [place];
    if (issue === null || !places.includes(under))
      throw refuse(`approved tail ${child} changed parent during the sweep`);
    assertConfirmedState(plan, issue, kind);
    if (isClosed(issue.state)) return null;
    assertTailKind(input, issue, kind);
    return issue;
  };
  const issue = await ready();
  if (issue === null) return;
  if (issue.parent?.identifier === key) {
    if (!(await isRelated(tracker, child, key))) {
      if ((await ready(key)) === null) return;
      await tracker.relate(child, "related", key);
    }
    await postMoveNote(plan, issue, kind, () => ready(key));
    if (kind === "person") await assertDestinationOpen(plan);
    if ((await ready(key)) === null) return;
    await tracker.updateIssue(child, { parent });
  }
  const moved = await ready(parent);
  if (moved !== null && owesBacklog(tracker, input, moved, kind))
    await tracker.transition(child, "backlog");
}

/** Check on fresh comments that the sweep is still authorized. */
function authorized({ tracker, input, key }: SweepPlan) {
  return assertAuthorized(tracker, key, input.close !== false, input.authorize);
}

async function closeEpic(plan: SweepPlan) {
  const { tracker, input, key } = plan;
  const after = await tracker.getIssue(key);
  if (
    after === null ||
    isClosed(after.state) ||
    !sameEpicScope(input.epic, after) ||
    after.children.some((child) => !isClosed(child.state))
  )
    throw refuse(`${key} has changed or still has open children`);
  const comments = await authorized(plan);
  if (!hasEpicWaiver(comments, input.replyUrl)) {
    await tracker.postComment(
      key,
      `Epic closure accepted in <${input.replyUrl}>.\n\n${EPIC_WAIVER_MARKER}`,
    );
    await authorized(plan);
  }
  await moveToDone(tracker, key);
}

/** Verify all tracker-side prerequisites before returning the write phase. */
export async function prepareSweepTracker(
  tracker: SweepTracker,
  input: SweepTrackerInput,
): Promise<() => Promise<void>> {
  const key = input.epic.identifier;
  if (localKey(tracker, input.personChecks ?? "") === key)
    throw refuse(
      `${key} is the standing issue_tracker.person_checks destination`,
    );
  const closing = input.close !== false;
  if (closing && tracker.stateName("done", input.epic.nativeType) === null)
    throw refuse(`${key} has no configured done state`);
  await assertAuthorized(tracker, key, closing, input.authorize);
  const tails = approvedTails(input);
  const destination = await readDestination(tracker, input);
  const plan: SweepPlan = { tracker, input, key, tails, destination };
  const moves = await planMoves(plan);

  return async () => {
    if ((await assertEpicUnchanged(plan)) === "done") {
      if (closing) return;
      throw refuse(`${key} closed before its follow-ups were settled`);
    }
    await authorized(plan);
    await assertDestinationOpen(plan);
    await postOperatorSteps(plan);
    for (const move of moves) await applyMove(plan, move);
    if (closing) await closeEpic(plan);
  };
}

/** Move an epic to done and read the state back. */
export async function moveToDone(
  tracker: Pick<Tracker, "transition" | "getIssue">,
  key: string,
): Promise<void> {
  await tracker.transition(key, "done");
  if ((await tracker.getIssue(key))?.state.type !== "completed")
    throw new TrackerRequestError(
      "unresolved",
      `${key} did not reach its done state`,
    );
}

/**
 * Record on the epic which verdict and confirmation close it, and what the
 * caller has to say about the children and the status pages. The marker names
 * the confirmation, so a repeat finds the comment whatever its text says by
 * then. `comments` are the caller's fresh read, already authorized.
 */
export async function recordClosing(
  tracker: Pick<Tracker, "postComment">,
  comments: readonly CommentFact[],
  input: {
    key: string;
    verdictUrl: string;
    replyUrl: string;
    /** Further paragraphs of the closing comment. */
    notes: readonly string[];
  },
): Promise<void> {
  const marker = confirmationMarker(input.replyUrl);
  if (comments.some((comment) => carriesMarker(comment, marker))) return;
  await tracker.postComment(
    input.key,
    [
      `Closing this epic on the accepted verdict <${input.verdictUrl}>, confirmed in <${input.replyUrl}>.`,
      ...input.notes,
      marker,
    ].join("\n\n"),
  );
}
