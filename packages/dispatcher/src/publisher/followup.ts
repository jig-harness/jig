// Scope: what the follow-up of a merge writes to the tracker. The agent asks,
// and this decides what may be written: one issue for deferrals, one comment
// on the issue of the merge, and closing it, or leaving it open in the state
// for operator steps while one is owed. The Hub's effect ledger and the
// hidden marks on new records keep later attempts from repeating a write.
import { remainingStateLabels } from "./tracker.ts";
import type { TrackerTarget } from "./effects.ts";
import {
  assertedText,
  assertedUnquotedText,
  KEY_LIST_SEPARATOR,
} from "../../../../plugin/shared/description-text.ts";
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
import { person, PublicationProblem } from "./problem.ts";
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

export const FOLLOWED_UP =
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
    const line = await forge.earlierLine(followup.prNumber, true);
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
) {
  if (update.sourceInstanceId !== expectedSource || update.itemId !== issue)
    return `${update.action} on ${update.sourceInstanceId}#${update.itemId}: only the issue of the merge is written to`;
  if (update.action === "assign" || update.action === "label-set")
    return `${update.action}: this host does not change assignees or labels`;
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
  const prefix = filingPrefix(marks);
  const prior = await tracker.filed(prefix, mergedAtMs);
  const incomplete = prior
    ? undefined
    : await tracker.incompleteFiling?.(prefix, mergedAtMs);
  const leftOut = filings
    .filter(({ assignee }) => assignee)
    .map(({ title }) => `create-followup: "${title}" has no assignee`);
  if (first && (prior || incomplete))
    leftOut.push(
      `create-followup: an earlier follow-up of this merge already filed one, so this one files no ${filings.map(({ title }) => `"${title}"`).join(", ")}`,
    );
  if (incomplete)
    return {
      prior,
      incomplete,
      leftOut,
      write: {
        action: "create-followup" as const,
        title: incomplete.title,
        body: incomplete.description,
        mark: prefix,
        relatesOnly: true as const,
      },
    };
  if (!first) return { prior, leftOut };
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
  const leftOver = deferred.length
    ? [
        "Left for later, and not filed as an issue:",
        ...deferred.map(({ title, comment }) => `### ${title}\n\n${comment}`),
      ].join("\n\n")
    : undefined;
  const base = [
    ...(said.length ? said : [summary]),
    ...(leftOver ? [leftOver] : []),
    ...(isReverted ? [REVERTED] : []),
  ].join("\n\n");
  const text =
    pullLink && !base.includes(pullLink)
      ? `${base}\n\nPull request: ${pullLink}`
      : base;
  return { text, ...(leftOver ? { leftOver } : {}) };
}

type FiledLink = NonNullable<
  Extract<TrackerWrite, { action: "comment" }>["filedLink"]
>;

function commentWrite(
  text: string,
  mark: string,
  operatorSteps?: true,
  filedLink?: FiledLink,
) {
  const body = `${text}\n\n${mark}`;
  if (body.length > TEXT_LIMIT)
    throw new PublicationProblem("failed", "The comment is too long");
  const write: TrackerWrite = {
    action: "comment",
    body,
    mark,
    ...(operatorSteps ? { operatorSteps } : {}),
    ...(filedLink ? { filedLink } : {}),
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
    whyNot(update, expectedSource, issue, targetState, waitsIn);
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
  filedLink?: FiledLink,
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
      writes: [
        commentWrite(combined, marks.operatorComment, true, filedLink).write,
      ],
      priorWrites: prior,
    };

  const notes = commentWrite(explanation, marks.operatorComment, true);
  const ordinary = prior.length
    ? []
    : [commentWrite(text, marks.comment, undefined, filedLink).write];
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
  filedLink?: FiledLink,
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
        filedLink,
      )),
      leftOut,
    };
  const combined = explanation ? `${text}\n\n${explanation}` : text;
  const body = fitsComment(combined, marks.comment) ? combined : text;
  const writes = isSaid
    ? []
    : [commentWrite(body, marks.comment, undefined, filedLink).write];
  return { body, writes, priorWrites, leftOut };
}

function commentPlan(
  found: ReturnType<typeof readFollowup>,
  asked: readonly Update[],
  {
    expectedSource,
    issue,
    isLinear,
    isReverted,
    prUrl,
    prNumber,
    filings,
  }: {
    readonly expectedSource: string;
    readonly issue: string;
    readonly isLinear: boolean;
    readonly isReverted: boolean;
    readonly prUrl: string | undefined;
    readonly prNumber: number;
    readonly filings: Awaited<ReturnType<typeof filing>>;
  },
) {
  const notedDeferrals =
    isLinear || filings.prior || filings.incomplete
      ? found.updates.filter(
          (update): update is Filing =>
            isFiling(update) &&
            update.sourceInstanceId === expectedSource &&
            update.itemId === issue,
        )
      : [];
  const comment = commentOf(
    asked,
    found.summary,
    isReverted,
    notedDeferrals,
    prUrl ? `${prUrl}${prNumber}` : undefined,
  );
  const filedLink: FiledLink | undefined =
    isLinear &&
    !filings.incomplete &&
    filings.write?.action === "create-followup" &&
    comment.leftOver
      ? { block: comment.leftOver, title: filings.write.title }
      : undefined;
  return { text: comment.text, filedLink };
}

function assembledFollowup({
  prNumber,
  issue,
  issueWorkId,
  mergedAtMs,
  issueUrl,
  isTaken,
  refused,
  leftOut,
  filings,
  comments,
  settled,
}: {
  readonly prNumber: number;
  readonly issue: string;
  readonly issueWorkId: string | undefined;
  readonly mergedAtMs: number;
  readonly issueUrl: string | undefined;
  readonly isTaken: boolean;
  readonly refused: readonly string[];
  readonly leftOut: readonly string[];
  readonly filings: Awaited<ReturnType<typeof filing>>;
  readonly comments: Awaited<ReturnType<typeof preparedComments>>;
  readonly settled: Settled | undefined;
}): PreparedFollowup {
  const priorWrites = [
    ...(filings.prior ? [receiptOf("create-followup", filings.prior)] : []),
    ...comments.priorWrites,
  ];
  const writes = isTaken
    ? []
    : [
        ...(filings.write ? [filings.write] : []),
        ...comments.writes,
        ...(settled?.writes ?? []),
      ];
  return {
    prNumber,
    issue,
    ...(issueWorkId ? { issueWorkId } : {}),
    mergedAtMs,
    ...(issueUrl ? { issueUrl } : {}),
    priorWrites,
    writes,
    leftOut: [
      ...(isTaken ? [FOLLOWED_UP] : []),
      ...refused,
      ...filings.leftOut,
      ...comments.leftOut,
      ...leftOut,
      ...(settled?.leftOut ?? []),
    ],
  };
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
  const plain = (text: string) => inert(text, places.origin, repo);
  const found = plainVerdict(readFollowup(claim, proposal, files), plain);
  const shown = await tracker.merge(prNumber, mergeSha);
  const { issue, baseBranch, mergedAtMs } = shown;
  const isReverted = await places.isReverted(baseBranch);
  const state = await tracker.issue(issue);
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
      targetState: state.targetState ?? "closed",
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
  const plan = commentPlan(found, asked, {
    expectedSource,
    issue,
    isLinear: linear !== undefined,
    isReverted,
    prUrl,
    prNumber,
    filings,
  });
  const comments = await preparedComments(
    tracker,
    merge,
    plan.text,
    settled,
    plain,
    plan.filedLink,
  );
  return {
    title: `Follow up on the merge of #${prNumber}`,
    body: comments.body,
    baseBranch,
    branch: baseBranch,
    followup: assembledFollowup({
      prNumber,
      issue,
      issueWorkId,
      mergedAtMs,
      issueUrl: state.url,
      isTaken,
      refused,
      leftOut,
      filings,
      comments,
      settled,
    }),
  };
}

export const closeDigest = (state: string, labels?: readonly string[]) =>
  digestOf(labels?.length ? JSON.stringify([state, labels]) : state);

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
      return await tracker.filed(write.mark, mergedAtMs, signal);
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

export function makeWrite(
  tracker: FollowupTracker,
  { issue }: PreparedFollowup,
  write: TrackerWrite,
  signal: AbortSignal,
): Promise<Written> {
  switch (write.action) {
    case "create-followup":
      if (write.relatesOnly)
        return (
          tracker.relateFiling?.(write.mark, signal) ??
          Promise.resolve({ refused: 404 })
        );
      return tracker.file(write.title, write.body, write.mark, signal);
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

export const whatOf = (write: TrackerWrite) =>
  "parks" in write && write.parks
    ? `Moving the issue to ${write.state}`
    : WHAT[write.action];

export function receiptOf(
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
