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
 *   without a labels list (a missing `manual-ops` would read as absent), or a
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
} from "../../../../shared/epic-closure.ts";
import { isRecord } from "../../../../shared/guards.ts";
import type {
  EpicAcceptanceFact,
  LabelLike,
  ReconcileChildInput,
  ReconcileInput,
} from "../reconcile_parent_status.ts";
import { LINKED_PR_STATES, type LinkedPrState } from "./linked-pr.ts";
import type { CommentFact } from "./tracker/port.ts";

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

const UNREAD_ACCEPTANCE: EpicAcceptanceFact = {
  verdict: "invalid",
  waived: false,
  unread: true,
};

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
    return UNREAD_ACCEPTANCE;
  const waived = hasEpicWaiver(comments);
  const reading = newestEpicAcceptance(comments, parentKey);
  if (reading.status === "none") return { verdict: null, waived };
  if (reading.status === "valid") return { verdict: reading.verdict, waived };
  const legacy = newestEpicVerdict(comments, parentKey);
  return legacy === "REJECT"
    ? { verdict: "REJECT", waived }
    : { verdict: "invalid", waived, invalidReason: reading.reason };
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
  if (!input.complete || parentLabels === null) return TRUNCATED;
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
