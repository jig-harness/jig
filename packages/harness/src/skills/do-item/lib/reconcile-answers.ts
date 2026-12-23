/**
 * The tracker port's answers, as `reconcile_parent_status.ts` reads them:
 * the parent issue and each of its children as `get_issue.ts` prints them
 * or the port's `getIssue` returns them, on any adapter. Whichever way the
 * caller read them (the scripts, or a harness's own integration whose
 * answers it put in this shape), they become one `ReconcileInput`, and every
 * gap fails the listing closed:
 *
 * - no parent, or an answer for another issue: the listing failed;
 * - a child listing not read to its end (`complete` not `true`), a parent
 *   without a labels list (a missing `manual-ops` would read as absent) or a
 *   readable state (a completed one would go unnoticed over open children), or a
 *   child whose answer is missing, is for another key, or has an unreadable
 *   state: the listing is truncated. Where the parent's answer lists its
 *   children, the answers must name exactly those keys.
 *
 * The parent's comments, where supplied, become its acceptance
 * (`acceptanceFromComments`); where absent, the listing carries none and an
 * epic is not read as accepted.
 */

import {
  type DatedComment,
  hasEpicWaiver,
  newestEpicAcceptance,
  newestEpicVerdict,
} from "../../../shared/epic-closure.ts";
import { isRecord } from "../../../../../../plugin/shared/guards.ts";
import {
  isEpic,
  type TrackerLabels,
} from "../../../../../../plugin/shared/tracker-labels.ts";
import type {
  EpicAcceptanceFact,
  LabelLike,
  ReconcileChildInput,
  ReconcileInput,
} from "../../../shared/pickup/epic-child.ts";
import {
  LINKED_PR_STATES,
  type LinkedPrState,
} from "../../../shared/pickup/linked-pr.ts";
import type { CommentFact } from "../../../../../../plugin/shared/tracker/port.ts";

/** One issue as the tracker port answers it; only these fields are read. */
export interface IssueAnswer {
  /** `get_issue.ts`'s: `false` when the read failed. */
  found?: boolean;
  identifier?: string;
  state?: { name?: string; type?: string };
  labels?: LabelLike[];
  /** The parent's own children, as `get_issue.ts` prints them: the keys the listing must answer for. */
  children?: Array<{ identifier?: string }>;
  nativeType?: string | null;
  isEpic?: boolean;
  /** A child's linked pull request, set by the caller (`linked-pr.ts`). */
  pullRequest?: LinkedPrState;
}

/** The parent, each child by the key its listing gave, and whether that listing was read to its end. */
export interface AnswersInput {
  issue: string;
  parent: IssueAnswer | null;
  children: Record<string, IssueAnswer | null>;
  complete: boolean;
  /**
   * The parent's comments as the port's `issueComments` gives them
   * (`list_comments.ts --verified`): `null` when they could not be read.
   * Absent where the transport has no write-verified comments.
   */
  comments?: CommentFact[] | null;
}

/** Whether `value` is the answers form rather than a `ReconcileInput`. */
export function isAnswersInput(value: unknown): value is AnswersInput {
  return (
    isRecord(value) &&
    typeof value.issue === "string" &&
    "parent" in value &&
    (value.parent === null || isRecord(value.parent)) &&
    isRecord(value.children) &&
    Object.values(value.children).every((c) => c === null || isRecord(c)) &&
    typeof value.complete === "boolean"
  );
}

const unreadAcceptance = (detail: string): EpicAcceptanceFact => ({
  verdict: "invalid",
  waived: false,
  unread: true,
  detail,
});

const isOptional = (v: unknown, ok: (x: unknown) => boolean): boolean =>
  v === undefined || ok(v);

/** Whether `value` is a comment fact the verdict and waiver readers can trust the shape of. */
function isCommentFact(value: unknown): value is DatedComment {
  if (!isRecord(value)) return false;
  return (
    typeof value.body === "string" &&
    typeof value.createdAt === "string" &&
    typeof value.trusted === "boolean" &&
    isOptional(value.unverifiedAuthority, (x) => typeof x === "boolean") &&
    isOptional(value.ownReadBack, (x) => typeof x === "boolean") &&
    isOptional(
      value.authorRepositoryWriter,
      (x) => x === null || typeof x === "boolean",
    ) &&
    isOptional(value.editedAt, (x) => x === null || typeof x === "string") &&
    isOptional(value.url, (x) => typeof x === "string")
  );
}

/** Whether a waiver was posted by an author whose write permission could not be read. */
function hasUnverifiedWaiver(comments: readonly DatedComment[]): boolean {
  return hasEpicWaiver(
    comments
      .filter(
        (c) =>
          c.unverifiedAuthority === true || c.authorRepositoryWriter === null,
      )
      .map(({ body }) => ({ body, trusted: true })),
  );
}

/**
 * The parent's acceptance from its comments. A verdict counts only with its
 * metadata envelope, as the sweep's `--close-accepted` requires, so an ACCEPT
 * without one reads as invalid. An invalid newest verdict that still reads
 * REJECT on its marker is reported as REJECT. Comments that are not a list of
 * well-shaped facts fail closed as unread.
 */
export function acceptanceFromComments(
  comments: unknown,
  parentKey: string,
): EpicAcceptanceFact {
  if (!Array.isArray(comments) || !comments.every(isCommentFact))
    return unreadAcceptance(
      comments === null
        ? "the read of the comments failed"
        : "the supplied comments are not the list `list_comments.ts --verified` prints",
    );
  const waived = hasEpicWaiver(comments);
  const reading = newestEpicAcceptance(comments, parentKey);
  if (reading.status === "none")
    return waived || !hasUnverifiedWaiver(comments)
      ? { verdict: null, waived }
      : {
          verdict: null,
          waived,
          detail:
            "a waiver comment's author write permission could not be verified, so read the comments again",
        };
  if (reading.status === "valid") return { verdict: reading.verdict, waived };
  const legacy = newestEpicVerdict(comments, parentKey);
  return legacy === "REJECT"
    ? { verdict: "REJECT", waived }
    : { verdict: "invalid", waived, detail: reading.reason };
}

const TRUNCATED: ReconcileInput = {
  found: true,
  truncated: true,
  parentLabels: [],
  children: [],
};

/** A state the reconciler can read: `get_issue.ts`'s unreadable marker, or no name and no category, is not. */
function readableState(state: unknown): { name: string; type: string } | null {
  if (!isRecord(state)) return null;
  // A field that is present with the wrong type is malformed, not absent.
  if (state.name !== undefined && typeof state.name !== "string") return null;
  if (state.type !== undefined && typeof state.type !== "string") return null;
  const name = state.name ?? "";
  const type = state.type ?? "";
  if (name.trim() === "" && type === "") return null;
  if (type === "unknown" && (name === "Unknown" || name.trim() === ""))
    return null;
  return { name, type };
}

const labelsOf = (v: unknown): LabelLike[] | null =>
  Array.isArray(v) &&
  v.every(
    (l) => typeof l === "string" || (isRecord(l) && typeof l.name === "string"),
  )
    ? (v as LabelLike[])
    : null;

function childOf(
  key: string,
  answer: IssueAnswer | null,
): ReconcileChildInput | null {
  if (answer === null || answer.found === false || answer.identifier !== key)
    return null;
  const state = readableState(answer.state);
  if (state === null) return null;
  const labels = labelsOf(answer.labels);
  const pr = answer.pullRequest;
  return {
    state,
    ...(labels === null ? {} : { labels }),
    nativeType:
      typeof answer.nativeType === "string" ? answer.nativeType : null,
    ...(pr !== undefined && (LINKED_PR_STATES as readonly string[]).includes(pr)
      ? { pullRequest: pr }
      : {}),
  };
}

/** The reconciler's input from the tracker port's answers. */
export function listingFromAnswers(input: AnswersInput): ReconcileInput {
  const { parent } = input;
  if (
    parent === null ||
    parent.found === false ||
    parent.identifier !== input.issue
  )
    return { found: false, parentLabels: [], children: [] };
  const parentLabels = labelsOf(parent.labels);
  const parentState = readableState(parent.state);
  if (!input.complete || parentLabels === null || parentState === null)
    return TRUNCATED;
  // Answers for exactly the children the parent lists: an omitted child
  // would read as done, and an extra one is another issue's.
  // A listing that is present but not an array is unreadable, not omitted.
  if (parent.children !== undefined && !Array.isArray(parent.children))
    return TRUNCATED;
  if (Array.isArray(parent.children)) {
    const expected = new Set(
      parent.children.map((c) =>
        isRecord(c) && typeof c.identifier === "string" ? c.identifier : null,
      ),
    );
    const given = Object.keys(input.children);
    if (
      expected.has(null) ||
      given.length !== expected.size ||
      given.some((k) => !expected.has(k))
    )
      return TRUNCATED;
  }
  const children = Object.entries(input.children).map(([key, answer]) =>
    childOf(key, answer),
  );
  if (children.some((c) => c === null)) return TRUNCATED;
  return {
    found: true,
    parentLabels,
    parentState,
    parentNativeType:
      typeof parent.nativeType === "string" ? parent.nativeType : null,
    ...(typeof parent.isEpic === "boolean"
      ? { parentIsEpic: parent.isEpic }
      : {}),
    children: children as ReconcileChildInput[],
    ...(input.comments === undefined
      ? {}
      : { acceptance: acceptanceFromComments(input.comments, input.issue) }),
  };
}

/**
 * The listing with whether its parent is an epic, for answers that do not say
 * (a harness's own integration): read from the parent's labels and native type
 * by the one epic test. Where the repository recognizes epics by type and the
 * answer carries none, the type may not have been read, so the fact stays
 * unknown and the parent is held to an epic's acceptance. A tracker without
 * issue types (`typed` false) tells epics by label alone.
 */
export function withEpicFact(
  listing: ReconcileInput,
  labels: TrackerLabels,
  typed = true,
): ReconcileInput {
  if (listing.parentIsEpic !== undefined) return listing;
  const nativeType = listing.parentNativeType?.trim() || null;
  const names = listing.parentLabels.map((l) =>
    typeof l === "string" ? l : (l.name ?? ""),
  );
  const parentIsEpic = isEpic({ labels: names, nativeType }, labels);
  const typeUnread =
    typed && nativeType === null && labels.epicTypes.length > 0;
  if (!parentIsEpic && typeUnread) return listing;
  return { ...listing, parentIsEpic };
}
