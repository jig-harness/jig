// Scope: what the follow-up of a merge writes to the tracker. The agent asks,
// and this decides what of it may be written: issues for what was deferred, one
// comment on the issue of the merge, and closing it. The rest is named to the
// owner, who approves the exact texts. Every write carries a hidden mark of the
// merge, so none is made twice, not even by another try.
import type { TrackerTarget } from "./effects.ts";
import type { gitRepository } from "./git.ts";
import { commentMark, filedMark, followupKey } from "./marks.ts";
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
import type { Tracker, Written } from "./tracker.ts";

type Update = ReturnType<typeof readFollowup>["updates"][number];
type Filing = Extract<Update, { action: "create-followup" }>;

interface Places {
  readonly git: Pick<
    ReturnType<typeof gitRepository>,
    "prepare" | "isReverted"
  >;
  readonly tracker: Tracker;
  readonly baseBranch: string;
}

const REVERTED =
  "The merge was reverted afterwards, so what this issue asks for is not in the code.";

/** The issue for something that the change left for later. Labels are only
 * suggested, because one of them could start work on it by itself. */
function filingOf(
  { title, comment, labels }: Filing,
  origin: string,
  key: string,
): TrackerWrite {
  const mark = filedMark(key, title);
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
function whyNot(update: Update, { repo }: PublicationClaim, issue: string) {
  if (update.sourceInstanceId !== repo || update.itemId !== issue)
    return `${update.action} on ${update.sourceInstanceId}#${update.itemId}: only the issue of the merge is written to`;
  if (update.action === "assign" || update.action === "label-set")
    return `${update.action}: this host does not change assignees or labels`;
  if (update.action === "state-transition" && update.state !== "closed")
    return `state-transition to ${update.state}: this host only closes an issue`;
  return undefined;
}

interface Merge {
  readonly prNumber: number;
  readonly issue: string;
  readonly mergedAtMs: number;
  readonly key: string;
}

/** The issues to file, one for each title that no earlier try filed. */
async function filingsOf(
  asked: readonly Update[],
  { prNumber, issue, mergedAtMs, key }: Merge,
  tracker: Tracker,
) {
  const writes = new Map<string, TrackerWrite>();
  const leftOut: string[] = [];
  for (const update of asked)
    if (update.action === "create-followup" && !writes.has(update.title)) {
      const origin = `#${issue}, merged in #${prNumber}`;
      if (await tracker.filed(filedMark(key, update.title), mergedAtMs))
        leftOut.push(`create-followup: "${update.title}" is already filed`);
      else writes.set(update.title, filingOf(update, origin, key));
    }
  return { writes: [...writes.values()], leftOut };
}

/** Whether the issue may be closed, and why not. */
function closing(isAsked: boolean, isClosed: boolean, isReverted: boolean) {
  const writes: TrackerWrite[] =
    isAsked && !isClosed && !isReverted
      ? [{ action: "state-transition", state: "closed" }]
      : [];
  const leftOut = isReverted
    ? [
        `The merge was reverted, so the issue is not closed${isClosed ? ". It is closed already, and only a person can reopen it" : ""}`,
      ]
    : [];
  return { writes, leftOut };
}

export async function prepareFollowup(
  claim: PublicationClaim,
  prNumber: number,
  proposal: Proposal,
  files: string,
  { git, tracker, baseBranch }: Places,
): Promise<Pick<Prepared, "title" | "body"> & { followup: PreparedFollowup }> {
  const { repo, baseSha: mergeSha } = claim;
  const { summary, updates } = readFollowup(claim, proposal, files);
  const { issue, mergedAtMs } = await tracker.merge(prNumber, mergeSha);
  await git.prepare(baseBranch, mergeSha);
  const isReverted = await git.isReverted(mergeSha, prNumber);
  const { isClosed } = await tracker.issue(issue);
  const key = followupKey(repo, prNumber, mergeSha);
  const asked = updates.filter((update) => !whyNot(update, claim, issue));
  const merge = { prNumber, issue, mergedAtMs, key };
  const filings = await filingsOf(asked, merge, tracker);

  const said = asked.flatMap((update) =>
    update.action === "comment" ? [update.comment] : [],
  );
  const body = [
    ...(said.length ? said : [summary]),
    ...(isReverted ? [REVERTED] : []),
  ].join("\n\n");
  const mark = commentMark(key);
  const isSaid = await tracker.commented(issue, mark, mergedAtMs);
  const comment: TrackerWrite = {
    action: "comment",
    body: `${body}\n\n${mark}`,
    mark,
  };
  const isCloseAsked = asked.some(
    ({ action }) => action === "state-transition",
  );
  const close = closing(isCloseAsked, isClosed, isReverted);
  return {
    title: `Follow up on the merge of #${prNumber}`,
    body,
    followup: {
      prNumber,
      issue,
      mergedAtMs,
      writes: [
        ...filings.writes,
        ...(isSaid ? [] : [comment]),
        ...close.writes,
      ],
      leftOut: [
        ...updates.flatMap((update) => whyNot(update, claim, issue) ?? []),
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
export function trackerTarget(
  { workId, authorityGeneration }: PublicationClaim,
  { issue }: PreparedFollowup,
  write: TrackerWrite,
): TrackerTarget {
  const place = {
    sourceInstanceId: workId.split(":")[1] ?? "",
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

/** When GitHub shows a write as made, its revision. */
export async function shownWrite(
  tracker: Tracker,
  { issue, mergedAtMs }: PreparedFollowup,
  write: TrackerWrite,
): Promise<number | undefined> {
  switch (write.action) {
    case "create-followup":
      return await tracker.filed(write.mark, mergedAtMs);
    case "comment":
      return await tracker.commented(issue, write.mark, mergedAtMs);
    case "state-transition": {
      const { isClosed, revision } = await tracker.issue(issue);
      return isClosed ? revision : undefined;
    }
  }
}

export function makeWrite(
  tracker: Tracker,
  { issue }: PreparedFollowup,
  write: TrackerWrite,
): Promise<Written> {
  switch (write.action) {
    case "create-followup":
      return tracker.file(write.title, write.body);
    case "comment":
      return tracker.comment(issue, write.body);
    case "state-transition":
      return tracker.close(issue);
  }
}

export const WHAT: Readonly<Record<TrackerWrite["action"], string>> = {
  "create-followup": "Filing an issue",
  comment: "Commenting on the issue",
  "state-transition": "Closing the issue",
};
