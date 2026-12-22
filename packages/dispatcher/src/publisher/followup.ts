// Scope: what the follow-up of a merge writes to the tracker. The agent asks,
// and this decides what may be written: one issue for deferrals, one comment
// on the issue of the merge, and closing it, or leaving it open in the state
// for operator steps while one is owed. The Hub's effect ledger and the
// hidden marks on new records keep later attempts from repeating a write.
import { carryOut, type Work } from "./work.ts";
import type { AppliedProof, TrackerTarget } from "./effects.ts";
import { owedStep } from "../../../../plugin/shared/operator-steps.ts";
import { inert } from "./inert.ts";
import { parseLinearWorkId } from "./linear.ts";
import type { githubForge } from "./forge.ts";
import type { FollowupTracker } from "./linear-tracker.ts";
import { type Marks, marksOf } from "./marks.ts";
import { type closingRules, type Move, settleIssue } from "./operator-steps.ts";
import { person, PublicationProblem, StateStays } from "./problem.ts";
import {
  digestOf,
  type Proposal,
  type PublicationClaim,
  readFollowup,
} from "./proposal.ts";
import type {
  Prepared,
  PreparedFollowup,
  FollowupReceipt,
  TrackerWrite,
} from "./publications.ts";
import type { ObservedWrite, Written } from "./tracker.ts";

type Update = ReturnType<typeof readFollowup>["updates"][number];
type Filing = Extract<Update, { action: "create-followup" }>;

export interface Places {
  /** Whether the branch that was merged into has undone the merge since. */
  readonly isReverted: (baseBranch: string) => Promise<boolean>;
  readonly tracker: FollowupTracker;
  /** Whether the earlier dispatcher line took this follow-up. */
  readonly isTaken: () => Promise<boolean>;
  /** What the managed base says about closing an issue. */
  readonly rules: () => Promise<ReturnType<typeof closingRules>>;
  /** Where a change counts as delivered: the base the Hub recorded, or else
   * the default branch. */
  readonly managedBase: string;
  /** The publisher's own. */
  readonly directory: string;
  /** Where the forge's pages are. */
  readonly origin: string;
  /** Opening tracker work ID for non-GitHub trackers (e.g. Linear). */
  readonly issueWorkId?: string;
  /** Pull request link prefix (`<origin>/<repo>/pull/`) when required in comment. */
  readonly prUrl?: string;
}

/** GitHub takes a little more than this in one comment or issue. */
const TEXT_LIMIT = 60_000;

const FOLLOWED_UP =
  "The earlier dispatcher took the follow-up of this merge, so this one writes nothing more";

const UNPROVEN =
  "A comment says that the earlier dispatcher took this follow-up, and its author cannot write to the repository";

/** Whether the earlier dispatcher line took the follow-up of a pull request
 * that was taken over. */
export const takenBy =
  (
    forge: Pick<ReturnType<typeof githubForge>, "earlierLine">,
    followup: PublicationClaim["followup"],
  ) =>
  async () => {
    if (!followup?.takenOver) return false;
    const line = await forge.earlierLine(followup.prNumber);
    if (line.followupUnproven) throw new PublicationProblem("failed", UNPROVEN);
    return line.followedUp === true;
  };

const REVERTED =
  "The merge was reverted afterwards, so what this issue asks for is not in the code.";

/** The issue for something that the change left for later. Labels are only
 * suggested, because one of them could start work on it by itself. */
function filingOf(
  first: Filing,
  extra: readonly Filing[],
  origin: string,
  mark: string,
): TrackerWrite {
  const labels = new Set(
    [first, ...extra].flatMap((update) => update.labels ?? []),
  );
  const body = [
    first.comment,
    ...extra.map(({ title, comment }) => `### ${title}\n\n${comment}`),
    `Left over from ${origin}.`,
    labels.size ? `Suggested labels: ${[...labels].join(", ")}` : undefined,
    mark,
  ]
    .filter(Boolean)
    .join("\n\n");
  if (body.length > TEXT_LIMIT) throw person("deferrals-too-long");
  return { action: "create-followup", title: first.title, body, mark };
}

/** Whether an agent's word for a state means the one for operator steps. */
const isWaiting = (state: string, [waitsIn]: readonly string[]) =>
  state === "ops_pending" || state.toLowerCase() === waitsIn?.toLowerCase();

/** Why this host does not write an update that the agent asks for. */
function whyNot(
  update: Update,
  expectedSource: string,
  issue: string,
  targetState: string,
  waitsIn: readonly string[],
  isLinear: boolean,
) {
  if (update.sourceInstanceId !== expectedSource || update.itemId !== issue)
    return `${update.action} on ${update.sourceInstanceId}#${update.itemId}: only the issue of the merge is written to`;
  if (update.action === "assign" || update.action === "label-set")
    return `${update.action}: this host does not change assignees or labels`;
  if (isLinear && update.action === "create-followup")
    return `${update.action}: "${update.title}" is not filed in Linear, the comment names it`;
  if (
    update.action === "state-transition" &&
    update.state !== "closed" &&
    update.state !== targetState &&
    !isWaiting(update.state, waitsIn)
  )
    return `state-transition to ${update.state}: this host only closes an issue or leaves it waiting for an operator step`;
  return undefined;
}

const isFiling = (update: Update): update is Filing =>
  update.action === "create-followup";

interface Merge {
  readonly prNumber: number;
  readonly issue: string;
  readonly mergedAtMs: number;
  readonly marks: Marks;
}

/** Recognize old title-specific marks as well as today's single filing. */
const filingPrefix = ({ key }: Marks) => `<!-- ${key} `;

async function filing(
  asked: readonly Update[],
  { prNumber, issue, mergedAtMs, marks }: Merge,
  tracker: FollowupTracker,
) {
  const filings = asked.filter(isFiling);
  const [first, ...extra] = filings;
  const prior = await tracker.filed(filingPrefix(marks), mergedAtMs);
  const leftOut = filings
    .filter(({ assignee }) => assignee)
    .map(({ title }) => `create-followup: "${title}" has no assignee`);
  if (!first) return { prior, leftOut };
  if (prior)
    leftOut.push(
      `create-followup: an earlier follow-up of this merge already filed one, so this one files no ${filings.map(({ title }) => `"${title}"`).join(", ")}`,
    );
  return {
    prior,
    leftOut,
    write: prior
      ? undefined
      : filingOf(
          first,
          extra,
          issue === String(prNumber)
            ? `#${prNumber}`
            : `#${issue}, merged in #${prNumber}`,
          marks.filed(first.title),
        ),
  };
}

/** Why this merge does not finish its issue, whatever the agent found. */
function unfinished(
  { issue, baseBranch, text }: Awaited<ReturnType<FollowupTracker["merge"]>>,
  managedBase: string,
  issueKey?: string,
): string | undefined {
  if (baseBranch !== managedBase)
    return `The merge went into ${baseBranch} and not into ${managedBase}, so the issue is not closed`;
  const key = (issueKey ?? issue).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const says = (words: string) =>
    new RegExp(`\\b(?:${words}):?\\s+\\[?(?:\\S*[/#])?${key}\\b`, "i").test(
      text,
    );
  return says("part of") && !says("close[sd]?|fix(?:e[sd])?|resolve[sd]?")
    ? `The pull request is only part of ${issueKey ?? `#${issue}`}, so the issue is not closed`
    : undefined;
}

/** Whether the merge finishes the issue, and why not. */
function closing(
  asked: readonly Update[],
  arms: ReturnType<typeof readFollowup>["arms"],
  isClosed: boolean,
  isReverted: boolean,
  partial: string | undefined,
) {
  const isAsked = asked.some(({ action }) => action === "state-transition");
  const leftOut = [
    ...(partial && isAsked && !isClosed ? [partial] : []),
    ...arms
      .filter(({ status }) => status !== "settled")
      .map(
        ({ armId, status }) => `The agent did not settle "${armId}": ${status}`,
      ),
    ...(isReverted
      ? ["The merge was reverted, so the issue is not closed"]
      : []),
    ...(isReverted && isClosed
      ? ["The issue is closed already, and only a person can reopen it"]
      : []),
  ];
  const isFinished =
    !isClosed &&
    !isReverted &&
    !partial &&
    arms.some(
      ({ armId, status }) => armId === "tracker" && status === "settled",
    ) &&
    isAsked;
  return { isFinished, leftOut };
}

/** The one comment, which says what the agent asks to say, or else what it
 * found. Includes the pull request link when settling an external tracker. */
function commentOf(
  asked: readonly Update[],
  summary: string,
  isReverted: boolean,
  mark: string,
  deferred: readonly Filing[],
  settled: string | undefined,
  pullLink?: string,
) {
  const said = asked.flatMap((update) =>
    update.action === "comment" ? [update.comment] : [],
  );
  const base = [
    ...(said.length ? said : [summary]),
    ...(deferred.length ? ["Left for later, and not filed as an issue:"] : []),
    ...deferred.map(({ title, comment }) => `### ${title}\n\n${comment}`),
    ...(isReverted ? [REVERTED] : []),
    ...(settled ? [settled] : []),
  ].join("\n\n");
  const text =
    pullLink && !base.includes(pullLink)
      ? `${base}\n\nPull request: ${pullLink}`
      : base;
  if (text.length > TEXT_LIMIT)
    throw new PublicationProblem("failed", "The comment is too long");
  const write: TrackerWrite = {
    action: "comment",
    body: `${text}\n\n${mark}`,
    mark,
  };
  return { text, write };
}

export async function prepareFollowup(
  claim: PublicationClaim,
  prNumber: number,
  proposal: Proposal,
  files: string,
  { tracker, managedBase, directory, issueWorkId, prUrl, ...places }: Places,
): Promise<
  Pick<Prepared, "title" | "body" | "baseBranch" | "branch"> & {
    followup: PreparedFollowup;
  }
> {
  const { repo, baseSha: mergeSha } = claim;
  const linear = issueWorkId ? parseLinearWorkId(issueWorkId) : undefined;
  const said = readFollowup(claim, proposal, files);
  const plain = (text: string) => inert(text, places.origin, repo);
  const found = {
    ...said,
    summary: plain(said.summary),
    updates: said.updates.map((update) => ({
      ...update,
      ...("title" in update
        ? { title: plain(update.title.replace(/[\p{Cc}\s]+/gu, " ")) }
        : {}),
      ...("comment" in update && update.comment
        ? { comment: plain(update.comment) }
        : {}),
      ...("labels" in update && update.labels
        ? { labels: update.labels.map(plain) }
        : {}),
    })),
  };
  const shown = await tracker.merge(prNumber, mergeSha);
  const { issue, baseBranch, mergedAtMs } = shown;
  const isReverted = await places.isReverted(baseBranch);
  const state = await tracker.issue(issue);
  const targetState = state.targetState ?? "closed";
  const expectedSource = linear?.organizationId ?? repo;
  const marks = marksOf(directory, repo, prNumber, mergeSha);
  const rules = found.updates.some(
    ({ action }) => action === "state-transition",
  )
    ? await places.rules()
    : undefined;
  const waitsIn = rules && "waitsIn" in rules ? rules.waitsIn : [];
  const check = (update: Update) =>
    whyNot(
      update,
      expectedSource,
      issue,
      targetState,
      waitsIn,
      linear !== undefined,
    );
  const refused = found.updates.flatMap((update) => check(update) ?? []);
  const asked = found.updates.filter((update) => !check(update));
  const merge = { prNumber, issue, mergedAtMs, marks };
  const filings = await filing(asked, merge, tracker);
  const pullLink = prUrl ? `${prUrl}${prNumber}` : undefined;
  const close = closing(
    asked,
    found.arms,
    state.isClosed,
    isReverted,
    unfinished(shown, managedBase, state.issueKey),
  );
  const isTaken = await places.isTaken();
  const move: Move = { action: "state-transition", state: targetState };
  const settled =
    rules && close.isFinished && !isTaken
      ? await settleIssue(
          tracker,
          issue,
          state,
          rules,
          move,
          asked.some(
            (update) =>
              update.action === "state-transition" &&
              isWaiting(update.state, waitsIn),
          ),
        )
      : undefined;
  const comment = commentOf(
    asked,
    found.summary,
    isReverted,
    marks.comment,
    found.updates.filter(
      (update): update is Filing =>
        (linear !== undefined || filings.prior !== undefined) &&
        isFiling(update) &&
        update.sourceInstanceId === expectedSource &&
        update.itemId === issue,
    ),
    settled?.says && plain(settled.says),
    pullLink,
  );
  const isSaid = await tracker.commented(issue, marks.comment, mergedAtMs);
  return {
    title: `Follow up on the merge of #${prNumber}`,
    body: comment.text,
    baseBranch,
    branch: baseBranch,
    followup: {
      prNumber,
      issue,
      ...(issueWorkId ? { issueWorkId } : {}),
      mergedAtMs,
      ...(state.url ? { issueUrl: state.url } : {}),
      ...(settled?.manualOpsLabel
        ? { manualOpsLabel: settled.manualOpsLabel }
        : {}),
      priorWrites: [
        ...(filings.prior ? [receiptOf("create-followup", filings.prior)] : []),
        ...(isSaid ? [receiptOf("comment", isSaid)] : []),
      ],
      writes: isTaken
        ? []
        : [
            ...(filings.write ? [filings.write] : []),
            ...(isSaid ? [] : [comment.write]),
            ...(settled?.writes ?? []),
          ],
      leftOut: [
        ...(isTaken ? [FOLLOWED_UP] : []),
        ...refused,
        ...filings.leftOut,
        ...(isSaid
          ? ["comment: an earlier follow-up of this merge already wrote one"]
          : []),
        ...close.leftOut,
        ...(settled?.leftOut ?? []),
      ],
    },
  };
}

/** How the hub knows this write. */
function trackerTarget(
  { workId, authorityGeneration }: PublicationClaim,
  { issue, issueWorkId }: PreparedFollowup,
  write: TrackerWrite,
): TrackerTarget {
  const linear = issueWorkId ? parseLinearWorkId(issueWorkId) : undefined;
  const place = {
    sourceInstanceId: linear?.organizationId ?? workId.split(":")[1] ?? "",
    itemId: issue,
    bindingAuthorityGeneration: authorityGeneration,
  };
  switch (write.action) {
    case "create-followup":
      return {
        ...place,
        action: write.action,
        titleDigest: digestOf(write.title),
        bodyDigest: digestOf(write.body),
      };
    case "comment":
      return {
        ...place,
        action: write.action,
        bodyDigest: digestOf(write.body),
      };
    case "state-transition":
      return {
        ...place,
        action: write.action,
        targetState: write.state,
        bodyDigest: digestOf(write.state),
      };
  }
}

/** The write that a target names. */
export const writeOf = (
  { writes }: PreparedFollowup,
  target: TrackerTarget,
): TrackerWrite | undefined =>
  writes.find(
    (write) =>
      write.action === target.action &&
      (write.action !== "create-followup" ||
        !("titleDigest" in target) ||
        digestOf(write.title) === target.titleDigest),
  );

/** When the tracker shows a write as made, the record it shows. */
export async function shownWrite(
  tracker: FollowupTracker,
  { issue, mergedAtMs }: PreparedFollowup,
  write: TrackerWrite,
): Promise<ObservedWrite | undefined> {
  switch (write.action) {
    case "create-followup":
      return await tracker.filed(write.mark, mergedAtMs);
    case "comment":
      return await tracker.commented(issue, write.mark, mergedAtMs);
    case "state-transition": {
      const shown = await tracker.issue(issue, write.state);
      return (shown.inTargetState ?? shown.isClosed) ? shown : undefined;
    }
  }
}

function makeWrite(
  tracker: FollowupTracker,
  { issue }: PreparedFollowup,
  write: TrackerWrite,
): Promise<Written> {
  switch (write.action) {
    case "create-followup":
      return tracker.file(write.title, write.body);
    case "comment":
      return tracker.comment(issue, write.body, write.mark);
    case "state-transition":
      return write.parks
        ? tracker.park(issue, write.state, write.parks)
        : tracker.close(issue, write.state);
  }
}

const WHAT: Readonly<Record<TrackerWrite["action"], string>> = {
  "create-followup": "Filing an issue",
  comment: "Commenting on the issue",
  "state-transition": "Closing the issue",
};

const whatOf = (write: TrackerWrite) =>
  "parks" in write && write.parks
    ? `Moving the issue to ${write.state}`
    : WHAT[write.action];

function receiptOf(
  action: TrackerWrite["action"],
  { url }: ObservedWrite,
  fallback?: string,
  parkedIn?: string,
): FollowupReceipt {
  const link = url ?? fallback;
  return {
    action,
    ...(link ? { url: link } : {}),
    ...(parkedIn ? { parkedIn } : {}),
  };
}

/** Re-read the live base and issue right before claiming or sending a move. */
async function stillClose(
  isReverted: () => Promise<boolean>,
  tracker: FollowupTracker,
  { issue, mergedAtMs }: PreparedFollowup,
) {
  if (await isReverted())
    throw new StateStays("The merge was reverted, so the issue stays open");
  if (await tracker.reopened(issue, mergedAtMs))
    throw new StateStays(
      "The issue was reopened after the merge, so it stays open",
    );
}

/** Whether a step has come to be owed since. Asked once, just before a close is
 * sent, because an approval may have taken days. */
async function stillOwesNothing(
  tracker: FollowupTracker,
  { issue, manualOpsLabel }: PreparedFollowup,
) {
  if (manualOpsLabel === undefined) return;
  const owed = owedStep(await tracker.issue(issue), manualOpsLabel);
  if (owed)
    throw new StateStays(
      `The issue has come to owe an operator step, so it stays open: ${owed.why}`,
    );
}

/** Make the writes of a follow-up in order. A reverted merge closes nothing. */
export async function carryFollowup(
  work: Work,
  followup: PreparedFollowup,
  deps: {
    /** Whether the merge is undone by now. */
    readonly isReverted: () => Promise<boolean>;
    readonly tracker: FollowupTracker;
    readonly token: Work["token"];
    readonly label: string;
    readonly now: () => number;
    /** Whether the earlier dispatcher line took it. Asked before each write. */
    readonly isTaken: () => Promise<boolean>;
  },
) {
  const { isReverted, tracker, token, label, now, isTaken } = deps;
  const wroteAt = (revision: number): AppliedProof => ({
    kind: "tracker-write-applied",
    trackerRevision: revision,
    observedAtMs: now(),
  });
  const ended = {
    state: "published",
    pullRequest: followup.prNumber,
    ...(followup.leftOut.length ? { leftOut: followup.leftOut } : {}),
  } as const;
  for (const receipt of followup.priorWrites ?? [])
    work.publication.recordFollowup(receipt);
  let stays: StateStays | undefined;
  // Legacy preparations can contain several filings. A fresh preparation
  // combines them before making any more writes.
  if (
    followup.writes.filter(({ action }) => action === "create-followup")
      .length > 1
  )
    throw new PublicationProblem(
      "failed",
      "Prepare the follow-up again to combine its deferrals",
    );
  for (const write of followup.writes) {
    try {
      const record = (observed: ObservedWrite) => {
        work.publication.recordFollowup(
          receiptOf(
            write.action,
            observed,
            followup.issueUrl,
            "parks" in write && write.parks ? write.state : undefined,
          ),
        );
        return wroteAt(observed.revision);
      };
      const seen = async () => {
        const observed = await shownWrite(tracker, followup, write);
        return observed ? record(observed) : undefined;
      };
      const target = trackerTarget(work.request.claim, followup, write);
      await carryOut(
        { ...work, token },
        { effectKind: "tracker.write", target },
        whatOf(write),
        async () => {
          if (write.action === "state-transition")
            await stillClose(isReverted, tracker, followup);
          return await seen();
        },
        async () => {
          const before = await seen();
          if (before) return { applied: before };
          const result = await (async () => {
            if (write.action === "state-transition") {
              await stillClose(isReverted, tracker, followup);
              await stillOwesNothing(tracker, followup);
            }
            return await makeWrite(tracker, followup, write);
          })().catch((error: unknown) => {
            if (!(error instanceof StateStays)) throw error;
            stays = error;
            return { refused: 409 };
          });
          return "revision" in result
            ? { applied: record(result) }
            : {
                refused: {
                  kind: "tracker-http-rejected",
                  httpStatus: result.refused,
                  refusedAtMs: now(),
                  reason: `${label} answered ${result.refused}`,
                },
              };
        },
        async () => {
          if (await isTaken()) throw new StateStays(FOLLOWED_UP);
        },
      );
    } catch (error) {
      // The refused write alone ends the follow-up here, and nothing else that
      // went wrong meanwhile.
      const why = error instanceof PublicationProblem && stays ? stays : error;
      if (!(why instanceof StateStays)) throw error;
      return { ...ended, undone: why.message };
    }
  }
  return ended;
}
