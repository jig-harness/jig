// Scope: what the follow-up of a merge writes to the tracker. The agent asks,
// and this decides what of it may be written: issues for what was deferred, one
// comment on the issue of the merge, and closing it. The rest is named to the
// owner, who approves the exact texts. Every write carries a hidden mark of the
// merge, so none is made twice, not even by another try.
import { carryOut, type Work } from "./work.ts";
import type { AppliedProof, TrackerTarget } from "./effects.ts";
import type { gitRepository } from "./git.ts";
import { parseLinearWorkId } from "./linear.ts";
import type { FollowupTracker } from "./linear-tracker.ts";
import { type Marks, marksOf } from "./marks.ts";
import { PublicationProblem } from "./problem.ts";
import {
  digestOf,
  type Proposal,
  type PublicationClaim,
  readFollowup,
} from "./proposal.ts";
import type {
  Prepared,
  PreparedFollowup,
  TrackerWrite,
} from "./publications.ts";
import type { Written } from "./tracker.ts";

type Update = ReturnType<typeof readFollowup>["updates"][number];
type Filing = Extract<Update, { action: "create-followup" }>;

interface Places {
  readonly git: Pick<
    ReturnType<typeof gitRepository>,
    "prepare" | "isReverted"
  >;
  readonly tracker: FollowupTracker;
  /** Where a change counts as delivered: the base the Hub recorded, or else
   * the default branch. */
  readonly managedBase: string;
  /** The publisher's own. */
  readonly directory: string;
  /** Opening tracker work ID for non-GitHub trackers (e.g. Linear). */
  readonly issueWorkId?: string;
  /** Pull request link prefix (`<origin>/<repo>/pull/`) when required in comment. */
  readonly prUrl?: string;
}

/** GitHub takes a little more than this in one comment or issue. */
const TEXT_LIMIT = 60_000;

const REVERTED =
  "The merge was reverted afterwards, so what this issue asks for is not in the code.";

/** The issue for something that the change left for later. Labels are only
 * suggested, because one of them could start work on it by itself. */
function filingOf(
  { title, comment, labels }: Filing,
  origin: string,
  mark: string,
): TrackerWrite {
  const body = [
    comment,
    `Left over from ${origin}.`,
    labels?.length ? `Suggested labels: ${labels.join(", ")}` : undefined,
    mark,
  ];
  return {
    action: "create-followup",
    title,
    body: body.filter(Boolean).join("\n\n"),
    mark,
  };
}

/** Why this host does not write an update that the agent asks for. */
function whyNot(
  update: Update,
  expectedSource: string,
  issue: string,
  targetState: string,
  isLinear: boolean,
) {
  if (update.sourceInstanceId !== expectedSource || update.itemId !== issue)
    return `${update.action} on ${update.sourceInstanceId}#${update.itemId}: only the issue of the merge is written to`;
  if (update.action === "assign" || update.action === "label-set")
    return `${update.action}: this host does not change assignees or labels`;
  if (isLinear && update.action === "create-followup")
    return `${update.action}: this host settles Linear comments and state only`;
  if (
    update.action === "state-transition" &&
    update.state !== "closed" &&
    update.state !== targetState
  )
    return `state-transition to ${update.state}: this host only closes an issue`;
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

/** The issues to file, one for each title that no earlier try filed. */
async function filingsOf(
  asked: readonly Update[],
  { prNumber, issue, mergedAtMs, marks }: Merge,
  tracker: FollowupTracker,
) {
  const writes: TrackerWrite[] = [];
  const leftOut: string[] = [];
  const titles = new Set<string>();
  for (const update of asked.filter(isFiling)) {
    const { title, assignee } = update;
    const mark = marks.filed(title);
    if (titles.has(title))
      leftOut.push(`create-followup: "${title}" again, with another text`);
    else if (await tracker.filed(mark, mergedAtMs))
      leftOut.push(`create-followup: "${title}" is already filed`);
    else
      writes.push(filingOf(update, `#${issue}, merged in #${prNumber}`, mark));
    titles.add(title);
    if (assignee) leftOut.push(`create-followup: "${title}" has no assignee`);
  }
  return { writes, leftOut };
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

/** Whether the issue may be closed, and why not. */
function closing(
  asked: readonly Update[],
  arms: ReturnType<typeof readFollowup>["arms"],
  isClosed: boolean,
  isReverted: boolean,
  partial: string | undefined,
  targetState: string,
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
  const mayClose =
    !isClosed &&
    !isReverted &&
    !partial &&
    arms.some(
      ({ armId, status }) => armId === "tracker" && status === "settled",
    ) &&
    isAsked;
  const writes: TrackerWrite[] = mayClose
    ? [{ action: "state-transition", state: targetState }]
    : [];
  return { writes, leftOut };
}

/** The one comment, which says what the agent asks to say, or else what it
 * found. Includes the pull request link when settling an external tracker. */
function commentOf(
  asked: readonly Update[],
  summary: string,
  isReverted: boolean,
  mark: string,
  pullLink?: string,
) {
  const said = asked.flatMap((update) =>
    update.action === "comment" ? [update.comment] : [],
  );
  const base = [
    ...(said.length ? said : [summary]),
    ...(isReverted ? [REVERTED] : []),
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
  { git, tracker, managedBase, directory, issueWorkId, prUrl }: Places,
): Promise<
  Pick<Prepared, "title" | "body" | "baseBranch" | "branch"> & {
    followup: PreparedFollowup;
  }
> {
  const { repo, baseSha: mergeSha } = claim;
  const linear = issueWorkId ? parseLinearWorkId(issueWorkId) : undefined;
  const found = readFollowup(claim, proposal, files);
  const shown = await tracker.merge(prNumber, mergeSha);
  const { issue, baseBranch, mergedAtMs } = shown;
  await git.prepare(baseBranch, mergeSha);
  const isReverted = await git.isReverted(mergeSha, prNumber);
  const state = await tracker.issue(issue);
  const targetState = state.targetState ?? "closed";
  const expectedSource = linear?.organizationId ?? repo;
  const marks = marksOf(directory, repo, prNumber, mergeSha);
  const check = (update: Update) =>
    whyNot(update, expectedSource, issue, targetState, linear !== undefined);
  const refused = found.updates.flatMap((update) => check(update) ?? []);
  const asked = found.updates.filter((update) => !check(update));
  const merge = { prNumber, issue, mergedAtMs, marks };
  const filings = await filingsOf(asked, merge, tracker);
  const pullLink = prUrl ? `${prUrl}${prNumber}` : undefined;
  const comment = commentOf(
    asked,
    found.summary,
    isReverted,
    marks.comment,
    pullLink,
  );
  const isSaid = await tracker.commented(issue, marks.comment, mergedAtMs);
  const close = closing(
    asked,
    found.arms,
    state.isClosed,
    isReverted,
    unfinished(shown, managedBase, state.issueKey),
    targetState,
  );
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
      writes: [
        ...filings.writes,
        ...(isSaid ? [] : [comment.write]),
        ...close.writes,
      ],
      leftOut: [
        ...refused,
        ...filings.leftOut,
        ...(isSaid
          ? ["comment: an earlier follow-up of this merge already wrote one"]
          : []),
        ...close.leftOut,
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

/** When the tracker shows a write as made, its revision. */
export async function shownWrite(
  tracker: FollowupTracker,
  { issue, mergedAtMs }: PreparedFollowup,
  write: TrackerWrite,
): Promise<number | undefined> {
  switch (write.action) {
    case "create-followup":
      return await tracker.filed(write.mark, mergedAtMs);
    case "comment":
      return await tracker.commented(issue, write.mark, mergedAtMs);
    case "state-transition": {
      const { isClosed, inTargetState, revision } = await tracker.issue(
        issue,
        write.state,
      );
      return (inTargetState ?? isClosed) ? revision : undefined;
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
      return tracker.close(issue, write.state);
  }
}

const WHAT: Readonly<Record<TrackerWrite["action"], string>> = {
  "create-followup": "Filing an issue",
  comment: "Commenting on the issue",
  "state-transition": "Closing the issue",
};

/** Why the issue keeps the state it has. */
class StateStays extends Error {
  override name = "StateStays";
}

/** Make the writes of a follow-up in order. A reverted merge closes nothing. */
export async function carryFollowup(
  work: Work,
  prepared: Prepared,
  followup: PreparedFollowup,
  deps: {
    readonly git: Pick<
      ReturnType<typeof gitRepository>,
      "prepare" | "isReverted"
    >;
    readonly tracker: FollowupTracker;
    readonly token: Work["token"];
    readonly label: string;
    readonly now: () => number;
  },
) {
  const { baseBranch, baseSha: mergeSha } = prepared;
  const { git, tracker, token, label, now } = deps;
  const wroteAt = (revision: number): AppliedProof => ({
    kind: "tracker-write-applied",
    trackerRevision: revision,
    observedAtMs: now(),
  });
  const ended = {
    state: "published",
    pullRequest: followup.prNumber,
  } as const;
  for (const write of followup.writes)
    try {
      const seen = async () => {
        const at = await shownWrite(tracker, followup, write);
        return at === undefined ? undefined : wroteAt(at);
      };
      const target = trackerTarget(work.request.claim, followup, write);
      await carryOut(
        { ...work, token },
        { effectKind: "tracker.write", target },
        WHAT[write.action],
        async () => {
          if (write.action !== "state-transition") return await seen();
          await git.prepare(baseBranch, mergeSha);
          if (await git.isReverted(mergeSha, followup.prNumber))
            throw new StateStays(
              "The merge was reverted, so the issue stays open",
            );
          const { isClosed, inTargetState } = await tracker.issue(
            followup.issue,
            write.state,
          );
          if (isClosed && inTargetState === false)
            throw new StateStays(
              "The issue was closed in another state, so that state stays",
            );
          return await seen();
        },
        async () => {
          const before = await seen();
          if (before) return { applied: before };
          const result = await makeWrite(tracker, followup, write);
          return "revision" in result
            ? { applied: wroteAt(result.revision) }
            : {
                refused: {
                  kind: "tracker-http-rejected",
                  httpStatus: result.refused,
                  refusedAtMs: now(),
                  reason: `${label} answered ${result.refused}`,
                },
              };
        },
      );
    } catch (error) {
      if (!(error instanceof StateStays)) throw error;
      return { ...ended, undone: error.message };
    }
  return ended;
}
