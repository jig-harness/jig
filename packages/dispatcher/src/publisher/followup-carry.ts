// Scope: making the writes of a follow-up in order, and checking the live
// base and issue right before claiming or sending each move.
import { publicationRefusalCode } from "@jig/protocol/publication-preview";
import {
  closingAnswer,
  type MergedIssue,
  owedStep,
} from "../../../../plugin/shared/operator-steps.ts";
import type { AppliedProof, TrackerTarget } from "./effects.ts";
import {
  closeDigest,
  FOLLOWED_UP,
  makeWrite,
  type Places,
  receiptOf,
  shownWrite,
  whatOf,
} from "./followup.ts";
import { parseLinearWorkId } from "./linear.ts";
import type { FollowupTracker } from "./linear-tracker.ts";
import { PublicationProblem, StateStays } from "./problem.ts";
import { digestOf, type PublicationClaim } from "./proposal.ts";
import type { PreparedFollowup, TrackerWrite } from "./publications.ts";
import type { ObservedWrite } from "./tracker.ts";
import { carryOut, type Work } from "./work.ts";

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
        action: write.operatorSteps ? "operator-comment" : "comment",
        bodyDigest: digestOf(write.body),
      };
    case "state-transition":
      if (write.parks)
        return {
          ...place,
          action: "park-issue",
          targetState: write.state,
          removeLabels: [...write.parks],
          bodyDigest: digestOf(JSON.stringify([write.state, write.parks])),
        };
      return {
        ...place,
        action: write.action,
        targetState: write.state,
        ...(write.clearLabels?.length
          ? { removeLabels: [...write.clearLabels] }
          : {}),
        bodyDigest: closeDigest(write.state, write.clearLabels),
      };
  }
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

/** The next write must use a preparation that reflects current closing eligibility. */
export class FollowupChanged extends Error {
  override name = "FollowupChanged";
}

async function currentRules(readRules: Places["rules"]) {
  const current = await readRules();
  if ("unreadable" in current)
    throw new FollowupChanged(
      "The managed base no longer gives readable closing rules",
    );
  return current;
}

/** The labels a close removes must still be the managed workflow state labels
 * at handover: a base change since preparation can make one a hold label or
 * drop it from the state mapping. */
function sameStateLabels(
  { clearLabels = [] }: TrackerWrite & { action: "state-transition" },
  { stateLabels }: { readonly stateLabels: readonly string[] },
) {
  const ordered = (names: readonly string[]) =>
    JSON.stringify([...new Set(names)].sort());
  if (ordered(clearLabels) !== ordered(stateLabels))
    throw new FollowupChanged(
      "The managed workflow state labels changed before the close",
    );
}

/** Keep the inputs to owedStep, including whether the tracker showed them. */
function operatorEvidence(issue: MergedIssue) {
  return {
    labels: new Set(issue.labels),
    body: issue.body,
    labelsIncomplete: issue.labelsIncomplete,
    bodyIncomplete: issue.bodyIncomplete,
  };
}

type OperatorEvidence = ReturnType<typeof operatorEvidence>;

function sameOperatorEvidence(
  previous: OperatorEvidence | undefined,
  issue: MergedIssue,
): boolean {
  return (
    previous !== undefined &&
    previous.body === issue.body &&
    Boolean(previous.labelsIncomplete) === Boolean(issue.labelsIncomplete) &&
    Boolean(previous.bodyIncomplete) === Boolean(issue.bodyIncomplete) &&
    previous.labels.symmetricDifference(new Set(issue.labels)).size === 0
  );
}

/** Run a command before reserving the write so checkout, setup and execution
 * do not spend the admission deadline. An issue that still owes work at
 * handover needs an answer for the current managed tip and issue evidence. */
function closeCheck(
  tracker: FollowupTracker,
  { issue }: PreparedFollowup,
  readRules: Places["rules"],
  signal: AbortSignal,
  write: TrackerWrite & { action: "state-transition" },
) {
  let checked:
    | { baseSha: string; key: string; evidence: OperatorEvidence | undefined }
    | undefined;
  const rules = () => currentRules(readRules);
  return {
    async beforeReserve() {
      checked = undefined;
      const { ask, manualOpsLabel, baseSha } = await rules();
      if (!ask) return;
      const shown = await tracker.issue(issue, undefined, signal);
      if (shown.isClosed) return;
      const key = shown.issueKey ?? `#${issue}`;
      const evidence = operatorEvidence(shown);
      const answer = await closingAnswer(shown, manualOpsLabel, () => ask(key));
      if (!answer.closes)
        throw new FollowupChanged(`The issue stays open: ${answer.why}`);
      checked = {
        baseSha,
        key,
        evidence: answer.checked ? evidence : undefined,
      };
    },
    async beforeHandOver() {
      const current = await rules();
      sameStateLabels(write, current);
      const shown = await tracker.issue(issue, undefined, signal);
      if (shown.isClosed) return;
      if (current.ask) {
        if (
          checked?.baseSha !== current.baseSha ||
          checked.key !== (shown.issueKey ?? `#${issue}`)
        )
          throw new FollowupChanged(
            "The managed policy or issue changed before the close",
          );
        if (
          owedStep(shown, current.manualOpsLabel) &&
          !sameOperatorEvidence(checked.evidence, shown)
        )
          throw new FollowupChanged(
            "The issue's operator step evidence changed before the close",
          );
        return;
      }
      const answer = await closingAnswer(shown, current.manualOpsLabel);
      if (!answer.closes)
        throw new FollowupChanged(`The issue stays open: ${answer.why}`);
    },
  };
}

type FollowupDelivery = {
  /** Whether the merge is undone by now. */
  readonly isReverted: () => Promise<boolean>;
  readonly tracker: FollowupTracker;
  readonly rules: Places["rules"];
  readonly token: Work["token"];
  readonly label: string;
  readonly now: () => number;
  /** Whether the earlier dispatcher line took it. Asked before each write. */
  readonly isTaken: () => Promise<boolean>;
};

async function carryTrackerWrite(
  work: Work,
  followup: PreparedFollowup,
  write: TrackerWrite,
  { isReverted, tracker, rules, token, label, now, isTaken }: FollowupDelivery,
  effectWrite: TrackerWrite = write,
): Promise<{
  readonly stays?: StateStays;
  readonly written?: ObservedWrite;
}> {
  const wroteAt = (revision: number): AppliedProof => ({
    kind: "tracker-write-applied",
    trackerRevision: revision,
    observedAtMs: now(),
  });
  const { signal, claim } = work.request;
  let written: ObservedWrite | undefined;
  const record = (observed: ObservedWrite) => {
    written = observed;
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
    const observed = await shownWrite(tracker, followup, write, signal);
    return observed ? record(observed) : undefined;
  };
  const move = write.action === "state-transition";
  const guard =
    move && !write.parks
      ? write.alreadyClosed
        ? {
            beforeReserve: undefined,
            beforeHandOver: async () =>
              sameStateLabels(write, await currentRules(rules)),
          }
        : closeCheck(tracker, followup, rules, signal, write)
      : undefined;
  const stillMayMove = () =>
    move ? stillClose(isReverted, tracker, followup) : undefined;
  let stays: StateStays | undefined;
  const send = async () => {
    const before = await seen();
    if (before) return { applied: before };
    const made = await (async () => {
      await stillMayMove();
      return await makeWrite(tracker, followup, write, signal);
    })().catch((error: unknown) => {
      if (!(error instanceof StateStays)) throw error;
      stays = error;
      return { refused: 409 };
    });
    return "revision" in made
      ? { applied: record(made) }
      : {
          refused: {
            kind: "tracker-http-rejected" as const,
            httpStatus: made.refused,
            refusedAtMs: now(),
            reason: `${label} answered ${made.refused}`,
          },
        };
  };
  try {
    await carryOut(
      { ...work, token },
      {
        effectKind: "tracker.write",
        target: trackerTarget(claim, followup, effectWrite),
      },
      whatOf(write),
      async () => {
        await stillMayMove();
        return await seen();
      },
      send,
      async () => {
        if (await isTaken()) throw new StateStays(FOLLOWED_UP);
        if (guard) {
          await stillMayMove();
          await guard.beforeHandOver();
        }
      },
      guard?.beforeReserve,
    );
    if (!written) await work.pause.answered(seen);
    return { ...(written ? { written } : {}) };
  } catch (error) {
    const why = error instanceof PublicationProblem && stays ? stays : error;
    if (why instanceof StateStays) return { stays: why };
    throw error;
  }
}

const escapeLinkText = (text: string) => text.replace(/[\\[\]]/g, "\\$&");

const filedLink = (title: string, url: string) =>
  `Left for later, filed as [${escapeLinkText(title)}](${url}).`;

function commentWithFiledLink(
  write: TrackerWrite,
  filedUrl: string | undefined,
): TrackerWrite {
  if (write.action !== "comment" || !write.filedLink || !filedUrl) return write;
  const { block, title } = write.filedLink;
  return {
    ...write,
    body: write.body.replace(block, () => filedLink(title, filedUrl)),
  };
}

/** Whether the issue found or made for a filing holds what the filing asks
 * for. Text that somebody edited or Linear reformatted counts as other work:
 * the comment then keeps the deferrals, and none is lost. A tracker that does
 * not say what the issue holds finds it by a mark that names the title. */
function holdsFiling(
  write: TrackerWrite & { action: "create-followup" },
  { filed }: ObservedWrite,
): boolean {
  if (!filed) return true;
  // Linear can drop the hidden mark from a description. Keep the whitespace
  // within the text, where it can change Markdown rendering.
  const description = (text: string) =>
    text.replace(write.mark, "").replaceAll("\r\n", "\n").trimEnd();
  return (
    filed.title.trim() === write.title.trim() &&
    description(filed.body) === description(write.body)
  );
}

function filingUrl(
  write: TrackerWrite & { action: "create-followup" },
  observed: ObservedWrite,
  leftOut: string[],
): string | undefined {
  const { url } = observed;
  if (!url || holdsFiling(write, observed)) return url;
  if (!write.relatesOnly)
    leftOut.push(
      `create-followup: "${write.title}" was not filed: this merge already has a follow-up issue for other work, ${url}`,
    );
  return undefined;
}

function refusedFilingNote(
  write: TrackerWrite,
  followup: PreparedFollowup,
  error: unknown,
): string | undefined {
  if (write.action !== "create-followup") return undefined;
  if (!(error instanceof PublicationProblem)) return undefined;
  if (publicationRefusalCode(error.message) !== "write-refused")
    return undefined;
  if (write.relatesOnly)
    return `create-followup: the earlier issue "${write.title}" was not related: ${error.message}`;
  const hasFallback = followup.writes.some(
    (one) => one.action === "comment" && one.filedLink,
  );
  if (!hasFallback) return undefined;
  return `create-followup: "${write.title}" was not filed: ${error.message}`;
}

/** Make the writes of a follow-up in order. A reverted merge closes nothing. */
export async function carryFollowup(
  work: Work,
  followup: PreparedFollowup,
  deps: FollowupDelivery,
) {
  const leftOut = [...followup.leftOut];
  const ended = (undone?: string) => ({
    state: "published" as const,
    pullRequest: followup.prNumber,
    ...(leftOut.length ? { leftOut } : {}),
    ...(undone ? { undone } : {}),
  });
  let filedUrl: string | undefined;
  for (const receipt of followup.priorWrites ?? [])
    work.publication.recordFollowup(receipt);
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
    const actual = commentWithFiledLink(write, filedUrl);
    try {
      const result = await carryTrackerWrite(
        work,
        followup,
        actual,
        deps,
        write,
      );
      if (result.stays) return ended(result.stays.message);
      if (write.action === "create-followup" && result.written)
        filedUrl = filingUrl(write, result.written, leftOut);
    } catch (error) {
      const note = refusedFilingNote(write, followup, error);
      if (!note) throw error;
      leftOut.push(note);
    }
  }
  return ended();
}
