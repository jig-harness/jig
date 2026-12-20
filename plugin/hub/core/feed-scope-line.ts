/**
 * One repository's line as a viewer with a list grant may read it: a table of
 * public fields for each of its rows (`feed-scope.ts` states the rule).
 */
import type {
  LineAnsweredHold,
  LineArea,
  LineCarried,
  LineDecision,
  LineLinks,
  LineMergeEvidence,
  LineNeed,
  LineOption,
  LinePark,
  LineQueued,
  LineReady,
  LineRepo,
  LineSession,
  LineSettled,
  LineWork,
  LineWorldReview,
  LineWorldState,
  NeedCause,
  OverlapReason,
  QuestionRecord,
} from "../../dispatch/lib/dashboard-contract.ts";
import type { ReportedRepoLine } from "./feed-fold.ts";
import { grantAllows, type ViewerGrant } from "./feed-grants.ts";
import {
  address,
  always,
  count,
  flag,
  hidden,
  item,
  link,
  linkAndWords,
  listOf,
  needing,
  orWithheld,
  ownRepository,
  plain,
  posted,
  readsItem,
  readsLink,
  readsRow,
  readsTarget,
  record,
  type Shape,
  type Shapes,
  shaped,
  target,
  time,
  WITHHELD,
} from "./feed-shapes.ts";
import { asObject } from "./host-wire.ts";

/** The objects of a reported list; a list that is none, or an entry that is not an object, brings nothing. */
function entries<T>(value: readonly T[] | undefined): T[] {
  return Array.isArray(value)
    ? value.filter((entry) => asObject(entry) !== null)
    : [];
}

const LINKS = record<LineLinks>({
  items: listOf((value, grant) => {
    const raw = asObject(value) ?? {};
    return readsRow(grant, { target: raw.key, url: raw.url })
      ? shaped({ key: item, url: link }, raw, grant)
      : null;
  }),
  prs: listOf(
    needing(
      record<LineLinks["prs"][number]>({ number: count, url: link }),
      "url",
    ),
  ),
});

const AREAS = listOf(record<LineArea>({ key: plain, highRisk: flag }));
const PRIORITY = record({ value: plain, readAt: time });
/** Live hub world state overlaid onto a granted repository's row: public forge/tracker facts only. */
const WORLD_STATE = record<LineWorldState>({
  observedAt: time,
  confirmedAt: time,
  state: posted,
  stateType: plain,
  head: plain,
  draft: flag,
  mergeable: flag,
  mergeStateStatus: plain,
  labels: listOf(posted),
  held: flag,
  failingChecks: listOf(posted),
  pendingChecks: listOf(posted),
  reviews: listOf(
    record<LineWorldReview>({ author: posted, state: plain, commit: plain }),
  ),
  assignees: listOf(posted),
});
/** What is missing. Why can repeat what a failed read of the host's said. */
const GAPS = listOf(record({ field: plain, reason: always(WITHHELD) }));
/** A round's reasons are the drive's fixed words for what its ledger says. */
const ROUND_GAPS = listOf(record({ field: plain, reason: plain }));

/** A person's answer, which is a comment: without a link the viewer may read, it is on another repository's item. */
export const ANSWERS = listOf(
  needing(
    record<NonNullable<LineDecision["answers"]>[number]>({
      author: posted,
      at: time,
      url: link,
      choice: record({ option: posted, recommended: flag, form: plain }),
      note: posted,
      free: flag,
      stale: record({ digest: plain }),
    }),
    "url",
  ),
);

/** What a question rests on, by a target the viewer may read or, for a comment, by who wrote it. */
const EVIDENCE: Shape = (value, grant) => {
  const raw = asObject(value);
  if (raw === null || !readsLink(grant, raw.url)) return null;
  const comment = raw.kind === "comment" || raw.kind === "thread";
  return comment || readsTarget(grant, raw.label)
    ? shaped({ kind: plain, label: posted, url: link }, raw, grant)
    : null;
};

/** A question's record; `option` is the shape of an option's name, which is posted only where the question is. */
const question = (option: Shape): Shape =>
  record<QuestionRecord>({
    id: plain,
    version: plain,
    receiver: address,
    evidence: listOf(EVIDENCE),
    sent: record({
      actor: posted,
      authenticatedBy: plain,
      at: time,
      option,
      url: link,
    }),
    receipt: record({ outcome: plain, at: time, detail: hidden }),
  });

const OPTION = record<LineOption>({
  id: plain,
  details: listOf(record({ label: posted, text: posted })),
  name: posted,
  changes: posted,
  costs: posted,
  recommended: flag,
  number: count,
});

/** What a decision shows whoever framed it. `words` is the shape of its key and its options. */
const decisionFacts = (words: Shape) => ({
  digest: plain,
  parkedAt: time,
  person: posted,
  key: words,
  kind: plain,
  decisionClass: plain,
  answers: ANSWERS,
  answerState: plain,
  unread: hidden,
  acted: record<NonNullable<LineDecision["acted"]>>({
    answer: linkAndWords,
    option: words,
    author: posted,
    outcome: plain,
    detail: hidden,
  }),
  answer: needing(
    record<NonNullable<LineDecision["answer"]>>({
      station: plain,
      address,
      on: plain,
      framedBy: plain,
    }),
    "address",
  ),
  questionRecord: question(words),
});

/** A decision a drive or a session framed, which it also posted where the person answers. */
const POSTED_DECISION: Shapes<LineDecision> = {
  ...decisionFacts(posted),
  decision: always(undefined),
  lines: listOf(posted),
  question: posted,
  recommendation: posted,
  options: listOf(OPTION),
  steps: listOf(posted),
};

/** Any other decision: the dispatcher's own cards name the workspace, the checkout or the process they are about, so only the standing goes out. */
const OTHER_DECISION: Shapes<LineDecision> = {
  ...decisionFacts(plain),
  lines: always([]),
  question: always(WITHHELD),
  recommendation: always(null),
};

/** Whether a need's decision was posted where the person answers it: a park's, which names no station, or a session's. */
const isPosted = (need: LineNeed, decision: LineDecision): boolean =>
  decision.answer === undefined
    ? need.cause === "parked"
    : decision.answer.framedBy === "session";

/**
 * Whether a need of each cause is about a piece of the repository's work,
 * which its readers see, rather than about the machine, its accounts or its
 * calls, which its owner does.
 */
export const PUBLIC_NEEDS: Readonly<Record<NeedCause, boolean>> = {
  "double-claim": true,
  "epic-acceptance-needed": true,
  "epic-acceptance-ready": true,
  "epic-acceptance-followups": true,
  "epic-acceptance-rejected": true,
  "no-allowed-provider": true,
  "red-base": true,
  "busy-holder": true,
  stalled: true,
  parked: true,
  "needs-person": true,
  "stopped-unknown": true,
  "followup-failed": true,
  "followup-stale": true,
  "release-owed": true,
  "nudge-unanswered": true,
  "pickup-question": true,
  "pickup-ended": true,
  "assigner-cannot-write": true,
  "epic-plan": true,
  "shared-account-quota": false,
  "tracker-unreachable": false,
  "account-sign-in": false,
  "account-credential-command": false,
  "account-startup": false,
  "account-credit": false,
  "low-quota": false,
  "calls-failing": false,
  "probe-floor": false,
  "state-storage": false,
  "dispatch-local-settings": false,
};

export const isPublicCause = (cause: string): boolean =>
  Object.hasOwn(PUBLIC_NEEDS, cause) && PUBLIC_NEEDS[cause as NeedCause];

const NEED: Shapes<Omit<LineNeed, "decisions" | "question">> = {
  cause: plain,
  urgent: flag,
  act: plain,
  stage: plain,
  repo: ownRepository,
  target: orWithheld(target),
  pr: count,
  item,
  url: link,
  title: posted,
  links: LINKS,
  since: time,
  reason: always(WITHHELD),
  notified: always(null),
  workspaces: always([]),
  covers: listOf(item),
  world: WORLD_STATE,
};

/** A need's own question can be the steward's or the dispatcher's, so it goes out only in the words of a decision that was posted. */
function scopeNeed(grant: ViewerGrant, need: LineNeed): LineNeed {
  const found = entries(need.decisions);
  const asked = found.some(
    (d) => isPosted(need, d) && d.question === need.question,
  );
  return {
    ...shaped(NEED, need, grant),
    ...(need.question === undefined
      ? {}
      : {
          question: need.question === null || asked ? need.question : WITHHELD,
        }),
    decisions: found.map((d) =>
      shaped(isPosted(need, d) ? POSTED_DECISION : OTHER_DECISION, d, grant),
    ),
  };
}

const needVisible = (grant: ViewerGrant, need: LineNeed): boolean =>
  isPublicCause(need.cause) && readsRow(grant, need);

const SESSION: Shapes<LineSession> = {
  record: plain,
  repo: ownRepository,
  stage: plain,
  target: orWithheld(target),
  pr: count,
  item,
  url: link,
  title: posted,
  links: LINKS,
  createdAt: time,
  launch: plain,
  launchReason: hidden,
  stuck: hidden,
  round: count,
  samples: listOf(record({ round: count, threads: count, at: time })),
  heartbeat: time,
  agent: record({ state: plain, since: time }),
  account: always(""),
  vendor: always(""),
  passTimeoutSec: always(null),
  workspace: always(null),
  replaces: always(null),
  episode: always(null),
  nudge: always(null),
  drifting: hidden,
  waiting: hidden,
  world: WORLD_STATE,
};

const OVERLAP: Shape = (value, grant) => {
  const raw = asObject(value);
  if (raw === null) return undefined;
  const on = entries(raw.on as OverlapReason["on"])
    .filter((ref) => readsRow(grant, { target: ref.ref, url: ref.url }))
    .map((ref) =>
      shaped({ kind: plain, ref: item, state: plain, url: link }, ref, grant),
    );
  return {
    ...shaped({ relation: plain, item: orWithheld(item) }, raw, grant),
    on,
    count: on.length,
    text: WITHHELD,
  };
};

const QUEUED: Shapes<LineQueued> = {
  source: plain,
  group: plain,
  stage: plain,
  repo: ownRepository,
  target: orWithheld(target),
  pr: count,
  item,
  url: link,
  title: posted,
  links: LINKS,
  why: always(WITHHELD),
  stale: flag,
  assignedBy: posted,
  hold: record({ leader: count, area: plain, since: time }),
  pickupHold: record({ by: posted, at: time }),
  launch: record({ outcome: plain, detail: always(WITHHELD) }),
  overlap: OVERLAP,
  world: WORLD_STATE,
};

const EVIDENCE_OF_MERGE = record<LineMergeEvidence>({
  priority: PRIORITY,
  releases: listOf((value, grant) => {
    const raw = asObject(value) ?? {};
    return readsRow(grant, { target: raw.item, url: raw.url })
      ? shaped({ item, title: posted, url: link }, raw, grant)
      : null;
  }),
  highRiskLines: count,
  changedLines: count,
  changedFiles: count,
  areas: AREAS,
  recheck: listOf(record({ pr: count, sharedFiles: count })),
  base: record({ branch: posted, head: plain }),
  head: plain,
  readyAt: time,
  gaps: GAPS,
});

const READY: Shapes<LineReady> = {
  repo: ownRepository,
  pr: count,
  url: orWithheld(link),
  title: posted,
  links: LINKS,
  head: plain,
  place: plain,
  route: plain,
  held: flag,
  lane: plain,
  // The board's words name checks, labels and people of the pull request.
  says: posted,
  act: plain,
  waitingFor: posted,
  command: always(null),
  withheld: plain,
  requested: listOf(posted),
  failing: listOf(posted),
  failingOmitted: count,
  conditions: listOf(record({ name: plain, met: flag, fact: plain })),
  unblocks: listOf(count),
  evidence: EVIDENCE_OF_MERGE,
  since: time,
  world: WORLD_STATE,
};

const WORK: Shapes<LineWork> = {
  repo: ownRepository,
  pr: count,
  item,
  observedAt: time,
  priority: PRIORITY,
  head: plain,
  base: plain,
  areas: AREAS,
  diff: record({ files: count, additions: count, deletions: count }),
  rounds: listOf(
    record({
      round: count,
      head: plain,
      at: time,
      newComments: count,
      unresolved: count,
      buildFailed: flag,
      conflict: flag,
      gaps: ROUND_GAPS,
    }),
  ),
  roundsOmitted: count,
  intervals: listOf(record({ kind: plain, from: time, to: time })),
  intervalsOmitted: flag,
  gaps: GAPS,
  world: WORLD_STATE,
};

const CARRIED: Shapes<LineCarried> = {
  repo: ownRepository,
  target: orWithheld(target),
  pr: count,
  url: orWithheld(link),
  drive: plain,
  why: always(WITHHELD),
};

const PARK: Shapes<LinePark> = {
  repo: ownRepository,
  pr: count,
  key: posted,
  kind: plain,
  digest: plain,
  parkedAt: time,
  class: plain,
  answers: ANSWERS,
};

const SETTLED: Shapes<Omit<LineSettled, "targets" | "questions">> = {
  repo: ownRepository,
  cause: plain,
  act: plain,
  title: posted,
  url: link,
  // The entry keeps the need's question, the steward's or the tick's reason alike, and does not say which.
  question: hidden,
  at: time,
  outcome: plain,
  by: plain,
  who: posted,
  via: plain,
  option: plain,
  recommended: flag,
  how: always(WITHHELD),
  answer: link,
  occurrence: linkAndWords,
};

/**
 * The questions of the targets that stay, in their order. A subset of the
 * targets cannot be matched to its questions, since one target can contribute
 * any number of them, so they stay only when every target does.
 */
function settledQuestions(
  entry: LineSettled,
  kept: readonly boolean[],
): readonly QuestionRecord[] | undefined {
  const { questions } = entry;
  if (questions === undefined || !kept.includes(false)) return questions;
  return undefined;
}

/** An entry of one answer: the targets it settled that the viewer may read; `null` when none is left. */
function scopeSettled(
  grant: ViewerGrant,
  entry: LineSettled,
): LineSettled | null {
  const all = Array.isArray(entry.targets) ? entry.targets : [];
  const kept = all.map((t) => readsTarget(grant, t));
  const targets = all.filter((_, i) => kept[i]);
  if (
    targets.length === 0 ||
    (entry.cause !== null && !isPublicCause(entry.cause)) ||
    !readsRow(grant, { target: targets[0], url: entry.url })
  )
    return null;
  const questions = settledQuestions(entry, kept);
  return {
    ...shaped(SETTLED, entry, grant),
    targets,
    // The title is one target's, and the entry does not say whose.
    ...(kept.includes(false) ? { title: null } : {}),
    // A steward's record and a tick's rule are the host's own.
    who: entry.by === "person" ? entry.who : null,
    ...(questions === undefined
      ? {}
      : {
          questions: listOf(question(plain))(
            questions,
            grant,
          ) as QuestionRecord[],
        }),
  };
}

function scopeAnsweredHold(
  grant: ViewerGrant,
  hold: LineAnsweredHold,
): LineAnsweredHold {
  return {
    ...shaped<LineAnsweredHold>(
      {
        repo: ownRepository,
        target: orWithheld(target),
        why: always(WITHHELD),
        heldBy: record({ author: posted, at: time, note: posted }),
      },
      hold,
      grant,
    ),
    ...(hold.need === undefined ? {} : { need: scopeNeed(grant, hold.need) }),
  };
}

/**
 * A repository's entry. `workOmitted` stays behind: it may count work about
 * an item outside the grant, whose rows are left out.
 */
const REPO: Shapes<Omit<LineRepo, "path">> = {
  slug: ownRepository,
  // Checked to be an image's `data:` URI where the line is read.
  icon: posted,
  lastSlug: (value, grant) =>
    typeof value === "string" && grantAllows(grant, value) ? value : undefined,
  stages: listOf(plain),
  tracker: record({
    adapter: plain,
    repository: (value, grant) =>
      typeof value === "string" && grantAllows(grant, value)
        ? value
        : undefined,
  }),
  refused: hidden,
  failedReads: listOf(
    record({
      record: plain,
      source: always(""),
      detail: always(WITHHELD),
    }),
  ),
  notes: always([]),
  workUnread: flag,
  boardUnread: hidden,
  readyOmitted: count,
  runId: plain,
  readAt: time,
  unobserved: flag,
  triedAt: time,
  trackerKept: record({
    readAt: time,
    runId: plain,
    reason: always(WITHHELD),
  }),
  worldObservedAt: time,
};

/** The line of one granted repository, its rows about anything else left out. */
export function scopeLine(
  grant: ViewerGrant,
  _repository: string,
  line: ReportedRepoLine,
): ReportedRepoLine {
  const rows = <T extends object>(
    shapes: Shapes<T>,
    list: readonly T[] | undefined,
    visible: (row: T) => boolean = () => true,
  ): T[] =>
    entries(list)
      .filter(visible)
      .map((row) => shaped(shapes, row, grant));
  return {
    ...shaped<Pick<ReportedRepoLine, "runId" | "startedAt" | "finishedAt">>(
      { runId: plain, startedAt: time, finishedAt: time },
      line,
      grant,
    ),
    // Both are the host's: its release, and how its tick over every repository ended.
    plugin: null,
    exitStatus: null,
    // The path only tells two checkouts apart, which the slug does here.
    repo: { ...shaped(REPO, line.repo, grant), path: "" },
    sessions: rows(SESSION, line.sessions, (row) => readsRow(grant, row)),
    needs: entries(line.needs)
      .filter((need) => needVisible(grant, need))
      .map((need) => scopeNeed(grant, need)),
    queue: rows(QUEUED, line.queue, (row) => readsRow(grant, row)),
    ready: rows(READY, line.ready),
    carried: rows(CARRIED, line.carried, (row) =>
      readsTarget(grant, row.target),
    ),
    parks: rows(PARK, line.parks),
    settled: entries(line.settled).flatMap(
      (entry) => scopeSettled(grant, entry) ?? [],
    ),
    answeredHolds: entries(line.answeredHolds)
      .filter(
        (hold) =>
          readsTarget(grant, hold.target) &&
          (hold.need === undefined || needVisible(grant, hold.need)),
      )
      .map((hold) => scopeAnsweredHold(grant, hold)),
    ...(line.work === undefined
      ? {}
      : {
          work: rows(
            WORK,
            line.work,
            (row) => typeof row.pr === "number" || readsItem(grant, row.item),
          ),
        }),
  };
}
