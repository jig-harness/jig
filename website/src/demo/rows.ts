// How the hub shows the demo's work: rows, Inbox items and merge controls. The
// states and the sentences are those of packages/hub/src/adapters/viewer, so
// the dashboard shows nothing here that a real hub could not send. No row
// carries a web address, because none of these repositories exists.
import type {
  IssueDependencyRef,
  LinkedPullSummary,
  MergeControl,
  MergeWait,
  MergeWish,
  ViewerInboxItem,
  ViewerMergeTarget,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { linesOf } from "./changes.ts";
import {
  type Attempt,
  type Issue,
  isReady,
  isRunning,
  type Item,
  mayStart,
  MINUTE,
  pickupLabel,
  type Pull,
  type Team,
  type Wish,
  workIdOf,
} from "./team.ts";

const LEASE_MS = 5 * MINUTE;
/** The hub reads a ready pull request again before its proof runs out. */
const REREAD_MS = 4 * MINUTE;
const READY_MS = 10 * MINUTE;
const WEEK_MS = 7 * 24 * 60 * MINUTE;

const iso = (atMs: number) =>
  new Date(Math.floor(atMs / 1000) * 1000).toISOString().replace(".000Z", "Z");

/** The last moment of a rhythm that started at `fromMs`. */
const lastBeat = (fromMs: number, everyMs: number, now: number) =>
  fromMs + Math.max(0, Math.floor((now - fromMs) / everyMs)) * everyMs;

const leaseEnd = ({ startedAtMs }: Attempt, now: number) =>
  lastBeat(startedAtMs, LEASE_MS / 2, now) + LEASE_MS;

const issueRefOf = ({
  repo,
  number,
}: Pick<Issue, "repo" | "number">): IssueDependencyRef => ({
  trackerInstanceId: "github.com",
  namespace: repo.id,
  issueId: String(number),
  issueKey: String(number),
});

const targetOf = (pull: Pull): ViewerMergeTarget => ({
  forgeId: "github.com",
  repoId: pull.repo.slug,
  pullId: String(pull.number),
  prNumber: pull.number,
  headSha: pull.headSha,
  baseSha: pull.baseSha,
  baseRef: "main",
  evidenceRevision: pull.revision,
});

const isStopped = ({ holds }: Item) =>
  holds.some(({ kind }) => kind === "stop");
const isHeld = ({ holds }: Item) => holds.some(({ kind }) => kind === "hold");

const checkedAt = (pull: Pull, now: number) =>
  lastBeat(pull.changedAtMs, REREAD_MS, now);

const REASONS = [
  "draft",
  "checks",
  "check-failed",
  "threads",
  "review",
  "hold",
  "stop",
  "jig-working",
] as const;
type Reason = (typeof REASONS)[number];

const WAIT_WORDS: Record<Reason, string> = {
  draft: "the draft to be marked ready",
  checks: "checks to finish",
  "check-failed": "a failed check to be repaired",
  threads: "review threads to be resolved",
  review: "the reviewer to review this commit",
  hold: "the hold to be lifted",
  stop: "the stop to be lifted",
  "jig-working": "Jig to finish its change",
};

function waitsOf(pull: Pull): Reason[] {
  const holds: Record<Reason, boolean> = {
    draft: pull.draft,
    checks: pull.checks === "running",
    "check-failed": pull.checks === "failed",
    threads: pull.openThreads > 0,
    review: !pull.reviewed && pull.checks === "passed",
    hold: isHeld(pull),
    stop: isStopped(pull),
    "jig-working": isRunning(pull),
  };
  return REASONS.filter((reason) => holds[reason]);
}

function controlText(item: Item): string[] {
  const stop = isStopped(item);
  if (isRunning(item) && item.holds.length)
    return [
      `Asked to ${stop ? "stop" : "hold"}. The machine has not confirmed it yet.`,
    ];
  return [
    ...(stop ? ["Stopped until a person releases it."] : []),
    ...(isHeld(item) ? ["On hold."] : []),
  ];
}

function endedText(item: Item, name: string): string {
  if (item.attempt?.end !== "asked") return `${name} ended.`;
  const waits = item.kind === "issue" && item.question;
  return `${name} asked a person${waits ? " and waits for the answer" : ""}.`;
}

function attemptText(item: Item, now: number): string[] {
  const { attempt } = item;
  if (!attempt) return [];
  const name =
    item.kind === "issue" || item.mergedAs
      ? `Attempt ${attempt.number}`
      : `Repair round ${attempt.number}`;
  const { approval } = attempt;
  if (attempt.endedAtMs !== undefined) return [endedText(item, name)];
  if (approval?.approvedBy)
    return [
      `Approved by ${approval.approvedBy} at ${iso(approval.approvedAtMs ?? now)}.`,
      "Waiting for its machine to publish.",
    ];
  if (approval && !item.holds.length) return [`${name} waits for approval.`];
  const lease = `is running; its lease ends at ${iso(leaseEnd(attempt, now))}.`;
  if (item.kind === "issue") return [`${name} ${lease}`];
  return item.mergedAs
    ? [`Follow-up attempt ${attempt.number} ${lease}`]
    : [`Repairing: round ${attempt.number} of 5 ${lease}`];
}

const FOLLOWUPS = {
  due: "Its follow-up is next.",
  working: "Its follow-up is under way.",
  done: "Its follow-up is done.",
};

function common(item: Item, reason: readonly string[]) {
  const { attempt } = item;
  // The agent is done before its result waits for a person.
  const agentEnd = attempt?.approval?.askedAtMs ?? attempt?.endedAtMs;
  return {
    repoId: item.repo.slug,
    workId: workIdOf(item),
    title: item.title,
    priority: item.priority,
    evidenceRevision: item.revision,
    updatedAtMs: item.changedAtMs,
    hostId: attempt?.machineId ?? null,
    ...(attempt
      ? {
          attempt: attempt.number,
          agentAccount: attempt.account,
          agentStartedAtMs: attempt.startedAtMs,
          ...(agentEnd === undefined ? {} : { agentEndedAtMs: agentEnd }),
        }
      : {}),
    ...(item.holds.length ? { holds: [...item.holds] } : {}),
    ...(reason.length ? { reason: reason.join(" ") } : {}),
  } satisfies Partial<ViewerRowUpdate>;
}

const awaitsApproval = ({ attempt, holds }: Item) =>
  attempt?.approval !== undefined &&
  attempt.endedAtMs === undefined &&
  !attempt.approval.approvedBy &&
  !holds.length;

function issueState(issue: Issue): ViewerRowUpdate["state"] {
  if (isRunning(issue)) return awaitsApproval(issue) ? "waiting" : "running";
  if (isStopped(issue)) return "stopped";
  return issue.askedFor && !issue.holds.length ? "queued" : "waiting";
}

const controlKinds = (item: Item) => [
  ...(isStopped(item) ? ["stopped" as const] : []),
  ...(isHeld(item) ? ["hold" as const] : []),
];

const linkedPull = (pull: Pull): LinkedPullSummary => ({
  ...targetOf(pull),
  title: pull.title,
  state: pull.mergedAs ? "merged" : pull.draft ? "draft" : "open",
  isDraft: pull.draft,
  author: pull.author,
  ciStatus: pull.checks,
  linkSource: "dispatcher",
});

function issueReason(issue: Issue, team: Team, now: number): string[] {
  const { attempt, opened } = issue;
  return [
    ...controlText(issue),
    ...(opened && attempt
      ? [
          `Attempt ${attempt.number} opened draft pull request #${opened.number}.`,
        ]
      : attemptText(issue, now)),
    ...(issue.askedFor && mayStart(issue, team)
      ? [`Offered to a machine until ${iso(issue.changedAtMs + LEASE_MS)}.`]
      : []),
    ...(attempt || issue.askedFor ? [] : ["No offer to a machine is open."]),
  ];
}

function issueRow(issue: Issue, team: Team, now: number): ViewerRowUpdate {
  const { attempt, opened } = issue;
  const blocker = team.items.find(
    ({ kind, number }) => kind === "issue" && number === issue.blockedBy,
  );
  const parent = team.items.find(
    ({ kind, number }) => kind === "issue" && number === issue.epic,
  );
  const kinds = [
    ...(awaitsApproval(issue) ? ["human-decision" as const] : []),
    ...controlKinds(issue),
    ...(blocker ? ["dependency-blocked" as const] : []),
  ];
  return {
    ...common(issue, issueReason(issue, team, now)),
    issueKey: String(issue.number),
    issueRef: issueRefOf(issue),
    state: issueState(issue),
    assignee: issue.assignee ?? null,
    issueLabels: groupOf(issue, team) === "queue" ? [pickupLabel] : [],
    blockedBy: blocker?.kind === "issue" ? [issueRefOf(blocker)] : [],
    ...(parent?.kind === "issue" ? { parentIssueRef: issueRefOf(parent) } : {}),
    ...(kinds.length ? { blockerKinds: kinds } : {}),
    ...(attempt?.approval && awaitsApproval(issue)
      ? { approvalAskedAtMs: attempt.approval.askedAtMs }
      : {}),
    ...(opened ? { linkedPulls: [linkedPull(opened)] } : {}),
  };
}

const liveWish = ({ wish }: Pull): Wish | undefined =>
  wish && wish.stage !== "ended" && wish.stage !== "merged" ? wish : undefined;

function pullReason(pull: Pull, now: number): string[] {
  const { mergedAs } = pull;
  if (mergedAs)
    return [
      `Pull request #${pull.number} was merged as ${mergedAs.slice(0, 12)}.`,
      FOLLOWUPS[pull.followup ?? "due"],
      ...(isRunning(pull) ? attemptText(pull, now) : []),
    ];
  return [
    ...controlText(pull),
    ...attemptText(pull, now),
    ...waitsOf(pull).map((wait) => `Waiting for ${WAIT_WORDS[wait]}.`),
  ];
}

function pullState(pull: Pull): ViewerRowUpdate["state"] {
  if (isRunning(pull)) return "running";
  if (pull.mergedAs) return "merged";
  if (isStopped(pull)) return "stopped";
  return isReady(pull) ? "ready-to-merge" : "blocked";
}

/** What the row of a pull request that is still open says besides. */
function openPull(pull: Pull, checked: number) {
  const kinds = [
    ...(pull.checks === "failed" ? ["ci-failing" as const] : []),
    ...(!pull.reviewed && pull.checks === "passed"
      ? ["review-needed" as const]
      : []),
    ...controlKinds(pull),
  ];
  return {
    mergeReadiness: isReady(pull) ? ("ready" as const) : ("blocked" as const),
    checking: false,
    readinessExpiresAtMs: pull.holds.length ? null : checked + READY_MS,
    approval: {
      target: targetOf(pull),
      sourceRevision: pull.revision,
      observedAtMs: checked,
      expiresAtMs: checked + READY_MS,
      coverage: "complete" as const,
      forgeDecision: "none" as const,
      jigRequirement: "unknown" as const,
      jigReason: "unknown" as const,
      humanHeadApproval: "unknown" as const,
      blockersComplete: false,
      approvalWait: "unknown" as const,
    },
    ...(kinds.length ? { blockerKinds: kinds } : {}),
  } satisfies Partial<ViewerRowUpdate>;
}

function pullRow(pull: Pull, now: number): ViewerRowUpdate {
  const { issue, mergedAs } = pull;
  const checked = checkedAt(pull, now);
  const wish = liveWish(pull);
  return {
    ...common(pull, pullReason(pull, now)),
    prNumber: pull.number,
    state: pullState(pull),
    author: pull.author,
    isDraft: pull.draft,
    ciStatus: pull.checks,
    mergeableState: "clean",
    unresolvedThreadCount: pull.openThreads,
    changedFiles: pull.files.length,
    ...linesOf(pull.files),
    ...(pull.repairs ? { repairRounds: pull.repairs } : {}),
    updatedAtMs: mergedAs ? pull.changedAtMs : checked,
    mergeTarget: targetOf(pull),
    ...(mergedAs ? { closedAtMs: pull.changedAtMs } : openPull(pull, checked)),
    ...(wish?.mode === "when-ready"
      ? { autoMergeUntilMs: wish.askedAtMs + WEEK_MS }
      : {}),
    ...(issue
      ? {
          linkedIssues: [
            {
              ...issueRefOf(issue),
              title: issue.title,
              linkSource: "dispatcher" as const,
            },
          ],
        }
      : {}),
  };
}

export const rowOf = (item: Item, team: Team, now: number): ViewerRowUpdate =>
  item.kind === "issue" ? issueRow(item, team, now) : pullRow(item, now);

/** The list that Work shows an item in. A pull request stands for its issue. */
export function groupOf(
  item: Item,
  team: Team,
): "active" | "pulls" | "queue" | "outside" | undefined {
  if (item.kind === "pull") return item.mergedAs ? undefined : "pulls";
  if (item.opened) return undefined;
  if (item.attempt) return "active";
  const isParent = team.items.some(
    (other) => other.kind === "issue" && other.epic === item.number,
  );
  return isParent ? "outside" : "queue";
}

const mergeOccurrence = (pull: Pull) =>
  `merge-ready:${workIdOf(pull)}:${pull.headSha}:${pull.revision}`;

const approvalInboxId = (id: string) => `publication:${id}`;
export const approvalOccurrence = ({ approval, number }: Attempt) =>
  `publication:${approval?.id}:${number}:${approval?.approvedBy ? "approved" : "none"}`;

/** What waits for a person, in the hub's order. */
export function inboxOf(team: Team, now: number): ViewerInboxItem[] {
  const about = (item: Item) => ({
    workId: workIdOf(item),
    repoId: item.repo.slug,
  });
  return team.items.flatMap((item): ViewerInboxItem[] => {
    if (item.kind === "pull") {
      if (!isReady(item) || liveWish(item)) return [];
      return [
        {
          ...about(item),
          inboxId: `merge-ready:${workIdOf(item)}:${item.headSha}`,
          occurrenceId: mergeOccurrence(item),
          category: "merge-ready",
          summary: `Ready to merge: PR #${item.number} · ${item.title}`,
          createdAtMs: checkedAt(item, now),
        },
      ];
    }
    const { question, attempt } = item;
    if (attempt?.approval && awaitsApproval(item))
      return [
        {
          ...about(item),
          inboxId: approvalInboxId(attempt.approval.id),
          occurrenceId: approvalOccurrence(attempt),
          category: "review-ready",
          summary: `Draft pull request waits for approval: #${item.number} · ${item.title}`,
          createdAtMs: attempt.approval.askedAtMs,
        },
      ];
    if (!question) return [];
    return [
      {
        ...about(item),
        inboxId: question.id,
        occurrenceId: question.id,
        questionDigest: question.digest,
        category: "needs-decision",
        summary: `An agent asks a question: #${item.number} · ${item.title}`,
        createdAtMs: question.askedAtMs,
        decision: {
          occurrenceId: question.id,
          questionDigest: question.digest,
          receiver: `pickup@${item.repo.slug}#${item.number}`,
          destination: { kind: "issue", issueRef: issueRefOf(item) },
          key: `question-${attempt?.number ?? 1}`,
          framingDigest: question.framingDigest,
          framing: question.framing,
          answerTo: "hub",
        },
      },
    ];
  });
}

const wishView = (wish: Wish, pull: Pull): MergeWish => ({
  requestId: wish.requestId,
  mode: wish.mode,
  stage: wish.stage,
  askedBy: wish.askedBy,
  askedAtMs: wish.askedAtMs,
  endsAtMs: wish.askedAtMs + (wish.mode === "merge" ? 60 * MINUTE : WEEK_MS),
  headSha: pull.headSha,
  ...(wish.stage === "merged" && pull.mergedAs
    ? { mergeCommitSha: pull.mergedAs, settledAtMs: pull.changedAtMs }
    : {}),
  ...(wish.stage === "ended"
    ? { endReason: "withdrawn" as const, settledAtMs: pull.changedAtMs }
    : {}),
});

/** Whether a person can ask for this merge now, and what it still waits for. */
export function mergeControl(pull: Pull): MergeControl {
  const waitsFor: MergeWait[] = waitsOf(pull);
  const wish = liveWish(pull);
  const held = pull.holds.length > 0;
  const unavailable = pull.mergedAs
    ? ("pull-closed" as const)
    : held
      ? ("held" as const)
      : undefined;
  const button = !unavailable && !waitsFor.length && !wish ? "merge" : "none";
  const later =
    !unavailable && waitsFor.length > 0 && !waitsFor.includes("check-failed");
  return {
    workId: workIdOf(pull),
    repoId: pull.repo.slug,
    prNumber: pull.number,
    title: pull.title,
    occurrenceId: mergeOccurrence(pull),
    evidenceRevision: pull.revision,
    headSha: pull.headSha,
    baseRef: "main",
    button,
    whenReady:
      wish?.mode === "when-ready"
        ? "on"
        : later && !wish
          ? "off"
          : "unavailable",
    waitsFor: pull.mergedAs ? [] : waitsFor,
    ...(unavailable ? { unavailable } : {}),
    ...(pull.mergedAs
      ? {}
      : {
          comparison: {
            baseSha: pull.baseSha,
            files: pull.files.map(({ path }) => ({ path })),
            checks: pull.checkNames.map((name, index) => ({
              name,
              required: true,
              status:
                pull.checks === "running"
                  ? ("pending" as const)
                  : pull.checks === "failed" && index === 0
                    ? ("failed" as const)
                    : ("passed" as const),
            })),
          },
        }),
    ...(held
      ? {
          releases: [
            {
              workId: workIdOf(pull),
              evidenceRevision: pull.revision,
              holds: [...pull.holds],
            },
          ],
        }
      : {}),
    ...(pull.wish ? { wish: wishView(pull.wish, pull) } : {}),
  };
}
