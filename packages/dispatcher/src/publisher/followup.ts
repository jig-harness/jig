// Scope: what the follow-up of a merge writes to the tracker. The agent asks,
// and this decides what may be written: one issue for deferrals, one comment
// on the issue of the merge, and closing it, or leaving it open in the state
// for operator steps while one is owed. The Hub's effect ledger and the
// hidden marks on new records keep later attempts from repeating a write.
import { carryOut, type Work } from "./work.ts";
import { remainingStateLabels } from "./tracker.ts";
import type { AppliedProof, TrackerTarget } from "./effects.ts";
import {
  assertedText,
  assertedUnquotedText,
  KEY_LIST_SEPARATOR,
} from "../../../../plugin/shared/description-text.ts";
import { closingAnswer } from "../../../../plugin/shared/operator-steps.ts";
import { inert } from "./inert.ts";
import { parseLinearWorkId } from "./linear.ts";
import type { githubForge } from "./forge.ts";
import type { FollowupTracker } from "./linear-tracker.ts";
import { type Marks, marksOf } from "./marks.ts";
import {
  type closingRules,
  type Move,
  type Settled,
  settleIssue,
} from "./operator-steps.ts";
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
  readonly rules: () => Promise<
    ReturnType<typeof closingRules> & { readonly baseSha: string }
  >;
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

/** One key in a list, however it is written: `#12`, `owner/name#12`, `ENG-12`,
 * its web address, or a Markdown link of any of them. The lookahead finds the
 * key once, so a long run of slashes costs no backtracking. */
const LISTED_KEY =
  "(?=[^\\s,&]*?(?:[/#]|\\b[a-z]\\w*-)\\d+\\b)[^\\s,&]*[^\\s,&.;:]";

const escapeKey = (key: string) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Whether `text` names `key` right after `phrase`, alone or anywhere in the
 * list of keys there. A bare number is a key only right after the phrase. */
function names(text: string, phrase: string, target: string): boolean {
  return new RegExp(
    `${phrase}(?:(?:${LISTED_KEY}${KEY_LIST_SEPARATOR})+(?!\\d))?\\[?${target}\\b`,
    "im",
  ).test(text);
}

/** Why this merge does not finish its issue, whatever the agent found. */
function unfinished(
  { issue, baseBranch, text }: Awaited<ReturnType<FollowupTracker["merge"]>>,
  {
    managedBase,
    repo,
    origin,
  }: Pick<Places, "managedBase" | "origin"> & {
    repo: string;
  },
  issueKey?: string,
): string | undefined {
  if (baseBranch !== managedBase)
    return `The merge went into ${baseBranch} and not into ${managedBase}, so the issue is not closed`;
  const key = escapeKey(issueKey ?? issue);
  const linkedKey = `(?:\\S*[/#])?${key}`;
  const isPartOf = names(
    assertedUnquotedText(text),
    "^[ \\t]*part[ \\t]+of(?::[ \\t]*|[ \\t]+)",
    linkedKey,
  );
  const closingKey =
    issueKey === undefined
      ? `(?:#|${escapeKey(repo)}#|${escapeKey(`${origin}/${repo}/issues/`)})?${key}`
      : linkedKey;
  const closes = names(
    assertedText(text),
    "\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\\s+",
    closingKey,
  );
  return isPartOf && !closes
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

/** The ordinary comment, which says what the agent asks to say, or else what it
 * found. Includes the pull request link when settling an external tracker. */
function commentOf(
  asked: readonly Update[],
  summary: string,
  isReverted: boolean,
  deferred: readonly Filing[],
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
  ].join("\n\n");
  const text =
    pullLink && !base.includes(pullLink)
      ? `${base}\n\nPull request: ${pullLink}`
      : base;
  return text;
}

function commentWrite(text: string, mark: string, operatorSteps?: true) {
  const body = `${text}\n\n${mark}`;
  if (body.length > TEXT_LIMIT)
    throw new PublicationProblem("failed", "The comment is too long");
  const write: TrackerWrite = {
    action: "comment",
    body,
    mark,
    ...(operatorSteps ? { operatorSteps } : {}),
  };
  return { text, write };
}

function plainVerdict(
  said: ReturnType<typeof readFollowup>,
  plain: (text: string) => string,
) {
  return {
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
}

async function selectUpdates(
  found: ReturnType<typeof readFollowup>,
  {
    issue,
    state,
    expectedSource,
    targetState,
    partial,
    isReverted,
    isTaken,
    isLinear,
  }: {
    readonly issue: string;
    readonly state: Awaited<ReturnType<FollowupTracker["issue"]>>;
    readonly expectedSource: string;
    readonly targetState: string;
    readonly partial: string | undefined;
    readonly isReverted: boolean;
    readonly isTaken: boolean;
    readonly isLinear: boolean;
  },
  tracker: FollowupTracker,
  readRules: Places["rules"],
) {
  // The initial read targets the configured settlement state, which may be
  // open in Linear. Reaching it already settles this follow-up.
  const settledState = state.isClosed || state.inTargetState === true;
  const trackerSettled = found.arms.some(
    ({ armId, status }) => armId === "tracker" && status === "settled",
  );
  const closeOf = (updates: readonly Update[]) =>
    closing(updates, found.arms, settledState, isReverted, partial);
  const couldMove = closeOf(
    found.updates.filter(
      (update) =>
        update.sourceInstanceId === expectedSource && update.itemId === issue,
    ),
  ).isFinished;
  const mayClearClosed =
    !isLinear &&
    state.isClosed &&
    state.labels.length > 0 &&
    !isReverted &&
    !partial &&
    trackerSettled;
  const rules =
    (couldMove || mayClearClosed) && !isTaken ? await readRules() : undefined;
  const waitsIn = rules && "waitsIn" in rules ? rules.waitsIn : [];
  const check = (update: Update) =>
    whyNot(update, expectedSource, issue, targetState, waitsIn, isLinear);
  const refused = found.updates.flatMap((update) => check(update) ?? []);
  const asked = found.updates.filter((update) => !check(update));
  const close = closeOf(asked);
  const move: Move = { action: "state-transition", state: targetState };
  const waits = asked.some(
    (update) =>
      update.action === "state-transition" && isWaiting(update.state, waitsIn),
  );
  let settled: Settled | undefined;
  if (rules && close.isFinished) {
    settled = await settleIssue(tracker, issue, state, rules, move, waits);
  } else if (rules && mayClearClosed) {
    if ("unreadable" in rules)
      settled = {
        writes: [],
        leftOut: [
          `The issue's state labels are not cleared, because .config/jig.yaml of the base branch cannot be used: ${rules.unreadable}`,
        ],
      };
    else if (
      remainingStateLabels(state.labels, null, rules.stateLabels).length > 0
    )
      settled = {
        writes: [
          {
            action: "state-transition",
            state: targetState,
            clearLabels: rules.stateLabels,
            alreadyClosed: true,
          },
        ],
        leftOut: [],
      };
  }
  return { asked, refused, settled, leftOut: close.leftOut };
}

const fitsComment = (text: string, mark: string) =>
  text.length + mark.length + 2 <= TEXT_LIMIT;

interface FollowupCommentSite {
  readonly issue: string;
  readonly mergedAtMs: number;
  readonly marks: Marks;
}

async function operatorComments(
  tracker: FollowupTracker,
  { issue, mergedAtMs, marks }: FollowupCommentSite,
  text: string,
  explanation: string,
  prior: FollowupReceipt[],
) {
  const explained = await tracker.commented(
    issue,
    marks.operatorComment,
    mergedAtMs,
  );
  if (explained)
    return {
      body: text,
      writes: [],
      priorWrites: [...prior, receiptOf("comment", explained)],
    };
  const combined = `${text}\n\n${explanation}`;
  if (!prior.length && fitsComment(combined, marks.operatorComment))
    return {
      body: combined,
      writes: [commentWrite(combined, marks.operatorComment, true).write],
      priorWrites: prior,
    };

  const notes = commentWrite(explanation, marks.operatorComment, true);
  const ordinary = prior.length
    ? []
    : [commentWrite(text, marks.comment).write];
  return {
    body: notes.text,
    writes: [...ordinary, notes.write],
    priorWrites: prior,
  };
}

async function preparedComments(
  tracker: FollowupTracker,
  site: FollowupCommentSite,
  text: string,
  settled: Settled | undefined,
  plain: (text: string) => string,
) {
  const { issue, mergedAtMs, marks } = site;
  const isSaid = await tracker.commented(issue, marks.comment, mergedAtMs);
  const priorWrites = isSaid ? [receiptOf("comment", isSaid)] : [];
  const leftOut = isSaid
    ? ["comment: an earlier follow-up of this merge already wrote one"]
    : [];
  const explanation = settled?.says ? plain(settled.says) : undefined;
  if (settled?.operatorSteps && explanation)
    return {
      ...(await operatorComments(
        tracker,
        site,
        text,
        explanation,
        priorWrites,
      )),
      leftOut,
    };
  const combined = explanation ? `${text}\n\n${explanation}` : text;
  const body = fitsComment(combined, marks.comment) ? combined : text;
  const writes = isSaid ? [] : [commentWrite(body, marks.comment).write];
  return { body, writes, priorWrites, leftOut };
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
  const found = plainVerdict(said, plain);
  const shown = await tracker.merge(prNumber, mergeSha);
  const { issue, baseBranch, mergedAtMs } = shown;
  const isReverted = await places.isReverted(baseBranch);
  const state = await tracker.issue(issue);
  const targetState = state.targetState ?? "closed";
  const expectedSource = linear?.organizationId ?? repo;
  const marks = marksOf(directory, repo, prNumber, mergeSha);
  const isTaken = await places.isTaken();
  const partial = unfinished(
    shown,
    { managedBase, repo, origin: places.origin },
    state.issueKey,
  );
  const { asked, refused, leftOut, settled } = await selectUpdates(
    found,
    {
      issue,
      state,
      expectedSource,
      targetState,
      partial,
      isReverted,
      isTaken,
      isLinear: linear !== undefined,
    },
    tracker,
    places.rules,
  );
  const merge = { prNumber, issue, mergedAtMs, marks };
  const filings = await filing(asked, merge, tracker);
  const notedDeferrals =
    linear || filings.prior
      ? found.updates.filter(
          (update): update is Filing =>
            isFiling(update) &&
            update.sourceInstanceId === expectedSource &&
            update.itemId === issue,
        )
      : [];
  const text = commentOf(
    asked,
    found.summary,
    isReverted,
    notedDeferrals,
    prUrl ? `${prUrl}${prNumber}` : undefined,
  );
  const comments = await preparedComments(tracker, merge, text, settled, plain);
  return {
    title: `Follow up on the merge of #${prNumber}`,
    body: comments.body,
    baseBranch,
    branch: baseBranch,
    followup: {
      prNumber,
      issue,
      ...(issueWorkId ? { issueWorkId } : {}),
      mergedAtMs,
      ...(state.url ? { issueUrl: state.url } : {}),
      priorWrites: [
        ...(filings.prior ? [receiptOf("create-followup", filings.prior)] : []),
        ...comments.priorWrites,
      ],
      writes: isTaken
        ? []
        : [
            ...(filings.write ? [filings.write] : []),
            ...comments.writes,
            ...(settled?.writes ?? []),
          ],
      leftOut: [
        ...(isTaken ? [FOLLOWED_UP] : []),
        ...refused,
        ...filings.leftOut,
        ...comments.leftOut,
        ...leftOut,
        ...(settled?.leftOut ?? []),
      ],
    },
  };
}

const closeDigest = (state: string, labels?: readonly string[]) =>
  digestOf(labels?.length ? JSON.stringify([state, labels]) : state);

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

/** The write that a target names. */
export const writeOf = (
  { writes }: PreparedFollowup,
  target: TrackerTarget,
): TrackerWrite | undefined =>
  writes.find((write) => {
    switch (target.action) {
      case "operator-comment":
        return (
          write.action === "comment" &&
          write.operatorSteps === true &&
          digestOf(write.body) === target.bodyDigest
        );
      case "comment":
        return (
          write.action === "comment" &&
          !write.operatorSteps &&
          digestOf(write.body) === target.bodyDigest
        );
      case "park-issue":
        return (
          write.action === "state-transition" &&
          write.parks !== undefined &&
          write.state === target.targetState &&
          digestOf(JSON.stringify([write.state, write.parks])) ===
            target.bodyDigest
        );
      case "state-transition":
        return (
          write.action === "state-transition" &&
          write.parks === undefined &&
          write.state === target.targetState &&
          closeDigest(write.state, write.clearLabels) === target.bodyDigest &&
          JSON.stringify(write.clearLabels ?? []) ===
            JSON.stringify(target.removeLabels ?? [])
        );
      case "create-followup":
        return (
          write.action === "create-followup" &&
          digestOf(write.title) === target.titleDigest
        );
      default:
        return false;
    }
  });

/** When the tracker shows a write as made, the record it shows. */
export async function shownWrite(
  tracker: FollowupTracker,
  { issue, mergedAtMs }: PreparedFollowup,
  write: TrackerWrite,
  signal?: AbortSignal,
): Promise<ObservedWrite | undefined> {
  switch (write.action) {
    case "create-followup":
      return await tracker.filed(write.mark, mergedAtMs);
    case "comment":
      return await tracker.commented(issue, write.mark, mergedAtMs);
    case "state-transition": {
      const shown = await tracker.issue(issue, write.state, signal);
      if (write.parks)
        return shown.inTargetState &&
          !shown.isClosed &&
          remainingStateLabels(shown.labels, write.state, write.parks)
            .length === 0
          ? shown
          : undefined;
      const cleared =
        !write.clearLabels?.length ||
        remainingStateLabels(shown.labels, null, write.clearLabels).length ===
          0;
      return (shown.inTargetState ?? shown.isClosed) && cleared
        ? shown
        : undefined;
    }
  }
}

function makeWrite(
  tracker: FollowupTracker,
  { issue }: PreparedFollowup,
  write: TrackerWrite,
  signal: AbortSignal,
): Promise<Written> {
  switch (write.action) {
    case "create-followup":
      return tracker.file(write.title, write.body);
    case "comment":
      return tracker.comment(issue, write.body, write.mark);
    case "state-transition":
      return write.parks
        ? tracker.park(issue, write.state, write.parks, signal)
        : tracker.close(
            issue,
            write.state,
            write.clearLabels,
            signal,
            write.alreadyClosed,
          );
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

/** Run a command before reserving the write so checkout, setup and execution
 * do not spend the admission deadline. After admission, check that the answer
 * is still for the managed tip and the same issue. The label/checklist path
 * reads the issue at handover instead. */
function closeCheck(
  tracker: FollowupTracker,
  { issue }: PreparedFollowup,
  readRules: Places["rules"],
  signal: AbortSignal,
  write: TrackerWrite & { action: "state-transition" },
) {
  let checked: { baseSha: string; key: string } | undefined;
  const rules = () => currentRules(readRules);
  return {
    async beforeReserve() {
      checked = undefined;
      const { ask, manualOpsLabel, baseSha } = await rules();
      if (!ask) return;
      const shown = await tracker.issue(issue, undefined, signal);
      if (shown.isClosed) return;
      const key = shown.issueKey ?? `#${issue}`;
      const answer = await closingAnswer(shown, manualOpsLabel, () => ask(key));
      if (!answer.closes)
        throw new FollowupChanged(`The issue stays open: ${answer.why}`);
      checked = { baseSha, key };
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
): Promise<StateStays | undefined> {
  const wroteAt = (revision: number): AppliedProof => ({
    kind: "tracker-write-applied",
    trackerRevision: revision,
    observedAtMs: now(),
  });
  const { signal, claim } = work.request;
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
        target: trackerTarget(claim, followup, write),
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
    return undefined;
  } catch (error) {
    const why = error instanceof PublicationProblem && stays ? stays : error;
    if (why instanceof StateStays) return why;
    throw error;
  }
}

/** Make the writes of a follow-up in order. A reverted merge closes nothing. */
export async function carryFollowup(
  work: Work,
  followup: PreparedFollowup,
  deps: FollowupDelivery,
) {
  const ended = {
    state: "published",
    pullRequest: followup.prNumber,
    ...(followup.leftOut.length ? { leftOut: followup.leftOut } : {}),
  } as const;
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
    const stays = await carryTrackerWrite(work, followup, write, deps);
    if (stays) return { ...ended, undone: stays.message };
  }
  return ended;
}
