// Scope: hosted GitHub direct dispatch (`OP-VIEW-21`, ADR-0023 v1.2,
// ADR-0019 v1.3) and dispatch eligibility helpers. Relay sends `work.dispatch`
// to the Hub FIRST and adds the configured pickup label (`jig:hub-pickup`) on
// GitHub SECOND, so a label from Relay never exists without a Hub dispatch
// behind it and Hub refusals write no label. If the label step fails after Hub
// acceptance, Relay states that clearly and offers to add the label without
// dispatching again.
import type {
  IssueDependencyRef,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import {
  issueSourceKind,
  type SourceKind,
  sourceKindOf,
} from "@jig/protocol/source-kind";
import type { Account } from "./credential-vault.ts";
import {
  carriedLabel,
  GitHubError,
  gitHubReason,
  type GitHubTarget,
  isGitHubRepositoryId,
} from "./github.ts";
import { mayOperate } from "./hub-actions.ts";
import type { LiveState, LiveViewer } from "./live-viewer.ts";
import { diagnostic, ViewerError, ViewerRefusal } from "./protocol.ts";
import { issueNumber } from "./structured-answer.ts";

type Pickup = { repositoryId: string; label: string };
export type Place = {
  repo: string;
  number: number;
  id: string;
  pull: boolean;
  pickup?: Pickup;
  linear?: true;
};

/** Dispatch uses the current feed row or a fresh scoped read for an item
 * that the active roster leaves outside. */
export async function dispatchEvidence(
  viewer: LiveViewer,
  workId: string,
  signal: AbortSignal,
) {
  const view = viewer.state.view;
  const row = view?.rows.get(workId);
  if (row || !view?.activeWork) return row;
  const fresh = await viewer.show(workId, signal);
  return (
    viewer.state.view?.rows.get(workId) ??
    (viewer.state.view?.activeWork ? fresh.row : undefined)
  );
}

export function dispatchPlaceFor(
  now: ViewerRowUpdate | undefined,
  pinned: ViewerRowUpdate,
  state: LiveState,
  refuse: (reason: string) => never,
): Place {
  if (
    !now?.issueRef ||
    !pinned.issueRef ||
    now.repoId !== pinned.repoId ||
    !sameIssue(now.issueRef, pinned.issueRef) ||
    now.evidenceRevision !== pinned.evidenceRevision ||
    now.attempt !== pinned.attempt
  )
    return refuse("The issue changed. Review it before dispatching.");
  const fault = dispatchFault(now, state);
  if (fault) refuse(fault);
  return (
    dispatchPlace(now, state.authority?.githubPickupLabel) ??
    refuse("Dispatch from the browser supports GitHub and bound Linear issues.")
  );
}

export function isPlace(value: unknown): value is Place {
  if (typeof value !== "object" || value === null) return false;
  const read = value as Record<string, unknown>;
  return (
    typeof read.repo === "string" &&
    typeof read.number === "number" &&
    typeof read.id === "string" &&
    typeof read.pull === "boolean" &&
    (read.linear === undefined || read.linear === true) &&
    (read.pickup === undefined || isPickup(read.pickup))
  );
}

function isPickup(value: unknown): value is Pickup {
  if (typeof value !== "object" || value === null) return false;
  const { repositoryId, label } = value as Record<string, unknown>;
  return (
    isGitHubRepositoryId(repositoryId) &&
    typeof label === "string" &&
    label.length > 0 &&
    Array.from(label).length <= 64
  );
}

/** GitHub intake uses the repository database ID and the issue number. */
export function hostedIssue(row: {
  readonly workId: string;
  readonly issueRef?: ViewerRowUpdate["issueRef"];
}): boolean {
  const ref = row.issueRef;
  return (
    !!ref &&
    sourceKindOf(ref.trackerInstanceId) === "github" &&
    isGitHubRepositoryId(ref.namespace) &&
    ref.issueId === ref.issueKey &&
    row.workId === workIdOf(ref)
  );
}

const workIdOf = ({
  trackerInstanceId,
  namespace,
  issueId,
}: IssueDependencyRef) => `issue:${trackerInstanceId}:${namespace}:${issueId}`;

const LINEAR_ISSUE_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
/** What the Hub takes as one part of a work ID. */
const ISSUE_ID = /^[A-Za-z0-9._-]+$/;

/** The kind of a tracker beside GitHub whose issue the Hub can dispatch.
 * Linear names an issue by a UUID; another kind may use any ID of the Hub. */
function trackerKind({
  workId,
  issueRef,
}: Pick<ViewerRowUpdate, "workId" | "issueRef">): SourceKind | undefined {
  if (!issueRef || workId !== workIdOf(issueRef)) return undefined;
  const kind = sourceKindOf(issueRef.trackerInstanceId);
  if (kind === "github" || kind === "unknown") return undefined;
  const id = kind === "linear" ? LINEAR_ISSUE_ID : ISSUE_ID;
  return id.test(issueRef.issueId) ? kind : undefined;
}

export const hubDispatchIssue = (
  row: Pick<ViewerRowUpdate, "workId" | "issueRef">,
) => hostedIssue(row) || trackerKind(row) !== undefined;

export function issuePlace(ref: IssueDependencyRef): Place | undefined {
  const number = issueNumber(ref);
  // The number of another kind of tracker's issue names none on GitHub.
  return number === undefined ||
    !["github", "linear"].includes(sourceKindOf(ref.trackerInstanceId)) ||
    !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(ref.namespace)
    ? undefined
    : { repo: ref.namespace, number, id: ref.issueId, pull: false };
}

function trackerPlace(
  repo: string,
  { issueId: id, issueKey }: IssueDependencyRef,
  kind: SourceKind,
): Place | undefined {
  const number = Number(/-(\d{1,15})$/.exec(issueKey)?.[1] ?? 0);
  const place = { repo, number, id, pull: false };
  // Another kind's key need not end in a number, and the Hub alone acts on it.
  if (kind !== "linear") return place;
  return number > 0 ? { ...place, linear: true } : undefined;
}

/** Labels move without a new evidence revision, so what is sent must come from
 * the row the Hub has just shown. */
function dispatchPlace(
  row: ViewerRowUpdate,
  label?: string,
): Place | undefined {
  const ref = row.issueRef;
  if (!ref) return undefined;
  const kind = trackerKind(row);
  if (kind) return trackerPlace(row.repoId, ref, kind);
  if (!hostedIssue(row)) return issuePlace(ref);
  const number = issueNumber(ref);
  if (number === undefined) return undefined;
  // An issue can carry the label before the Hub acted on it. Then only the
  // Hub's part is left, and nothing is written on GitHub.
  const missing = label && carriedLabel(row.issueLabels, label) === undefined;
  return {
    repo: row.repoId,
    number,
    id: ref.issueId,
    pull: false,
    ...(missing ? { pickup: { repositoryId: ref.namespace, label } } : {}),
  };
}

function sameIssue(a: IssueDependencyRef, b: IssueDependencyRef): boolean {
  return (
    a.trackerInstanceId === b.trackerInstanceId &&
    a.namespace === b.namespace &&
    a.issueId === b.issueId
  );
}

function openDependencies(row: ViewerRowUpdate, state: LiveState): string[] {
  if (!row.blockedBy?.length) return [];
  const hosted = hostedIssue(row);
  const rows = [...(state.view?.rows.values() ?? [])];
  return row.blockedBy
    .filter((ref) => {
      const known = rows.filter(
        ({ issueRef }) => issueRef !== undefined && sameIssue(issueRef, ref),
      );
      return hosted
        ? known.some(({ state }) => state !== "closed")
        : !known.some(({ workflowState }) => workflowState === "done");
    })
    .map(({ issueKey }) => issueKey);
}

/** Whether an issue that an attempt worked on may get another one. No pull
 * request of it is open, and where an attempt opened one that ended, the Hub
 * says that another attempt is available. */
export function mayStartAgain(row: ViewerRowUpdate): boolean {
  const pulls = row.linkedPulls ?? [];
  return (
    !row.hostId ||
    (pulls.every(({ state }) => state === "merged" || state === "closed") &&
      (!pulls.some(({ linkSource }) => linkSource === "dispatcher") ||
        /\bAnother attempt is available\./.test(row.reason ?? "")))
  );
}

function hostedWaiting(row: ViewerRowUpdate): boolean {
  return (
    row.state === "waiting" &&
    mayStartAgain(row) &&
    !row.blockerKinds?.includes("human-decision")
  );
}

const dispatchHeld =
  "A stop or hold is active on this issue. In Work, use Release a hold or stop, or release a related or wider control at its source (or ask whoever runs the hub). If a label holds the issue, remove it in the tracker, or ask the repository administrator to fix an invalid hold-label policy. Only a person can release a stop. Then choose Dispatch again.";

export function activeWork(row: ViewerRowUpdate): string | undefined {
  if (
    row.state === "stopped" ||
    row.driveState === "stopped" ||
    row.driveState === "held" ||
    row.blockerKinds?.some((kind) => kind === "stopped" || kind === "hold")
  )
    return dispatchHeld;
  if (
    row.prNumber !== undefined ||
    row.driveState !== undefined ||
    row.linkedPulls?.some(({ state }) => state === "open")
  )
    return "Work on this issue has already started.";
  const queued =
    row.workflowState === "queued" || row.workflowState === "backlogged";
  const waiting = hostedIssue(row)
    ? hostedWaiting(row)
    : queued && (!hubDispatchIssue(row) || hostedWaiting(row));
  return waiting ? undefined : "This issue is not waiting to start.";
}

function hostedDispatchFault(
  row: ViewerRowUpdate,
  state: LiveState,
): string | undefined {
  if (!mayOperate(state, row.repoId))
    return "Your Jig access does not allow dispatch.";
  if (state.view?.health.quarantineActive)
    return "Jig is recovering and not starting new work yet. Try again in a few minutes.";
  if (!row.issueLabels) return "Issue labels are unknown.";
  if (carriedLabel(row.issueLabels, "jig:hold") !== undefined)
    return "This issue has the jig:hold label. Remove it in the tracker, then choose Dispatch.";
  return undefined;
}

/** Why the Hub's evidence does not let this issue be dispatched. */
export function dispatchFault(
  row: ViewerRowUpdate,
  state: LiveState,
): string | undefined {
  const { issueRef } = row;
  if (!issueRef || issueRef.issueKey !== row.issueKey)
    return "This issue's identity is not verified.";
  const hosted = hubDispatchIssue(row);
  const hostedFault = hosted ? hostedDispatchFault(row, state) : undefined;
  if (hostedFault) return hostedFault;
  if (!dispatchPlace(row, state.authority?.githubPickupLabel))
    return "Dispatch from the browser supports GitHub and bound Linear issues.";
  if (row.blockedBy === undefined) return "Dependencies are unknown.";
  const open = openDependencies(row, state);
  if (open.length) return `Blocked by ${open.join(", ")}.`;
  if (row.blockerKinds?.includes("dependency-blocked"))
    return "A dependency still blocks this issue.";
  const active = activeWork(row);
  if (active) return active;
  if (hostedIssue(row)) return undefined;
  if (row.assignee === undefined) return "Assignment is unknown.";
  return row.assignee === null
    ? undefined
    : `Already assigned to ${row.assignee}.`;
}

const HUB_DISPATCH_REASONS: Readonly<Record<string, string>> = {
  "work-stopped": dispatchHeld,
  "effect-forbidden": "An open dependency blocks this issue.",
  "outside-scope": "Your Jig access does not allow dispatch.",
  "quarantine-active":
    "Jig is recovering and not starting new work yet. Try again in a few minutes.",
  "exclusivity-held": "Work on this issue is already offered or started.",
  "attempt-closed": "This issue is closed or already completed.",
  "budget-exhausted": "This issue has no attempts remaining.",
  "stale-revision":
    "The issue changed, or an attempt started or ended, since this page showed it. Review it again.",
  "dependency-unavailable":
    "Jig cannot dispatch this issue right now: every machine is paused, busy or offline, or the source could not be read.",
  "hub-busy": "Jig was busy and did not take this. Press again in a moment.",
  "not-found": "Jig could not find this issue.",
  "csrf-failed": "The browser session check failed. Reload and try again.",
};

const LINEAR_DISPATCH_REASONS: Readonly<Record<string, string>> = {
  "effect-forbidden":
    "This issue is still in Linear’s Triage, or an open dependency blocks it. Accept it in Linear first.",
  "exclusivity-held":
    "Someone has started this issue or is assigned to it in Linear, or Jig has already offered it.",
};

const linearWork = ({ workId }: Pick<ViewerRowUpdate, "workId">) =>
  issueSourceKind(workId) === "linear";

function hubDispatchReason(error: unknown, linear: boolean): string {
  if (error instanceof ViewerError) {
    const known =
      (linear && LINEAR_DISPATCH_REASONS[error.code]) ||
      HUB_DISPATCH_REASONS[error.code];
    if (known) return known;
  }
  return diagnostic(error, "Jig refused dispatch.");
}

/** Confirmation text describing what direct dispatch will send. */
function hostedDispatchSummary(
  label: string | undefined,
  login: string | undefined,
): string {
  if (label && login)
    return `Dispatch through Jig, then add label ${label} as ${login}`;
  if (label)
    return `Dispatch through Jig (label ${label} will not be added without an unlocked token)`;
  return "Dispatch through Jig";
}

/** Refusal codes produced only after the Hub checked replay lookup and
 * confirmed the original idempotency key had not committed. */
const PROVES_UNCOMMITTED = new Set([
  "work-stopped",
  "effect-forbidden",
  "exclusivity-held",
  "attempt-closed",
  "budget-exhausted",
  "stale-revision",
  "key-reused",
]);

export function refusalProvesUncommitted(code: string): boolean {
  return PROVES_UNCOMMITTED.has(code);
}

/** What a dispatch went past. */
export interface PastUnread {
  /** The pull requests that Jig could not rule out, in its words. */
  readonly unreadPulls?: string;
}

type HubDispatchStep =
  | {
      readonly ok: true;
      readonly linearLabelConfirmed?: true;
      readonly past?: PastUnread;
    }
  | {
      readonly ok: false;
      readonly refused: true;
      readonly code: string;
      readonly reason: string;
    }
  | { readonly ok: false; readonly refused: false; readonly reason: string };

/** The row a dispatch is sent for. `attempt` is the newest attempt that the
 * page showed, and its absence says it showed none. A dispatch kept by an
 * older page named no attempt, so it is repeated without one
 * (`attemptUnnamed`). */
export type DispatchRow = Pick<
  ViewerRowUpdate,
  "workId" | "evidenceRevision" | "attempt"
> & { readonly attemptUnnamed?: true };

const shownAttempt = (row: DispatchRow) =>
  row.attemptUnnamed ? {} : { attempt: row.attempt ?? null };

/** A Hub that takes no attempt answers `invalid-request`. One that recorded
 * this key without an attempt answers `key-reused`. Either gets the same
 * request without it, and decides it as before. */
const attemptRefused = (error: unknown) =>
  error instanceof ViewerRefusal &&
  (error.code === "invalid-request" || error.code === "key-reused");

/** Step 1 of ADR-0023 v1.2: send `work.dispatch` directly to the Hub. */
export async function runHubDispatch(
  viewer: LiveViewer,
  row: DispatchRow,
  idempotencyKey: string,
  signal: AbortSignal,
): Promise<HubDispatchStep> {
  try {
    let linearLabelConfirmed = false;
    let unreadPulls: string | null = null;
    const plain = {
      workId: row.workId,
      expectedEvidenceRevision: row.evidenceRevision,
      idempotencyKey,
    };
    const send = (payload: typeof plain & { attempt?: number | null }) =>
      viewer.change("work.dispatch", payload, signal, (headers) => {
        linearLabelConfirmed =
          headers.get("x-jig-linear-pickup-label") === "confirmed";
        unreadPulls = headers.get("x-jig-unread-pulls");
      });
    const named = { ...plain, ...shownAttempt(row) };
    await send(named).catch(async (error: unknown) => {
      if (!("attempt" in named) || !attemptRefused(error)) throw error;
      return await send(plain);
    });
    return {
      ok: true,
      ...(linearLabelConfirmed ? { linearLabelConfirmed: true } : {}),
      ...(unreadPulls ? { past: { unreadPulls } } : {}),
    };
  } catch (error) {
    return error instanceof ViewerRefusal
      ? {
          ok: false,
          refused: true,
          code: error.code,
          reason: hubDispatchReason(error, linearWork(row)),
        }
      : {
          ok: false,
          refused: false,
          reason: diagnostic(error, "Jig did not confirm dispatch."),
        };
  }
}

type LabelStep =
  | { readonly ok: true; readonly requests: number }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly uncertain: boolean;
    };

/** Step 2 of ADR-0023 v1.2: add the visible pickup label on GitHub after Hub
 * acceptance, persisting recovery before sending the write. */
export async function executeHostedLabel<
  T extends {
    readonly subject: string;
    readonly sender: Sender;
    readonly target: string;
    readonly place: Place;
    readonly row: DispatchRow;
    readonly idempotencyKey?: string | undefined;
  },
>(
  prepared: T,
  hooks: {
    readonly accountFor: (repo: string) => Account | undefined;
    readonly verifyActor: (account: Account) => Promise<void>;
    readonly verifyTarget: (account: Account) => Promise<GitHubTarget>;
    readonly saveWriting: (attempt: T) => boolean;
    readonly finish: (
      result:
        | {
            readonly state: "sent";
            readonly attempt: T;
            readonly requests: number;
          }
        | {
            readonly state: "unlabelled";
            readonly attempt: T;
            readonly reason: string;
            readonly labelUncertain?: boolean;
          },
    ) => void;
  },
): Promise<void> {
  const { place } = prepared;
  const { pickup } = place;
  if (!pickup)
    return hooks.finish({ state: "sent", attempt: prepared, requests: 0 });
  const account = hooks.accountFor(place.repo);
  if (!account)
    return hooks.finish({
      state: "unlabelled",
      attempt: prepared,
      reason: `No unlocked token answers for ${place.repo.split("/")[0]}.`,
    });
  const sender: Sender = {
    login: account.login,
    dispatchTo: account.dispatchTo,
    revision: account.revision,
  };
  const labelled: T = {
    ...prepared,
    sender,
    recovery: hostedDispatchRecovery(
      { ...prepared, sender },
      "labelling",
      prepared.idempotencyKey ?? "",
    ),
  };
  if (!hooks.saveWriting(labelled))
    return hooks.finish({
      state: "unlabelled",
      attempt: labelled,
      reason:
        "This browser refused to keep the recovery record, so the label was not added.",
    });
  const step = await runPickupLabel(
    account,
    { repo: place.repo, number: place.number, pickup },
    hooks.verifyActor,
    hooks.verifyTarget,
    (error) => writeReason(error, "The label was not added."),
  );
  hooks.finish(
    step.ok
      ? { state: "sent", attempt: labelled, requests: step.requests }
      : {
          state: "unlabelled",
          attempt: labelled,
          reason: step.reason,
          labelUncertain: step.uncertain,
        },
  );
}

/** Step 2 helper: perform actor/target checks and mark the issue on GitHub. */
async function runPickupLabel(
  account: Account,
  place: {
    readonly repo: string;
    readonly number: number;
    readonly pickup: { readonly repositoryId: string; readonly label: string };
  },
  verifyActor: (account: Account) => Promise<void>,
  verifyTarget: (account: Account) => Promise<GitHubTarget>,
  describeError: (error: unknown) => string,
): Promise<LabelStep> {
  const { door } = account;
  door.takeCount();
  try {
    await verifyActor(account);
    const live = await verifyTarget(account);
    if (carriedLabel(live.labels, place.pickup.label) === undefined) {
      await door.markForPickup(
        place.pickup.repositoryId,
        place.number,
        place.pickup.label,
      );
    }
    return { ok: true, requests: door.takeCount() };
  } catch (error) {
    return {
      ok: false,
      reason: describeError(error),
      uncertain: error instanceof GitHubError && error.uncertain,
    };
  }
}

/** `meaning` is what a failure before any write leaves true. */
export function writeReason(
  error: unknown,
  meaning = "Nothing was sent.",
): string {
  if (error instanceof GitHubError) {
    const reason = gitHubReason(error);
    return error.uncertain
      ? `${reason} The change may or may not have been made.`
      : `${reason} ${meaning}`;
  }
  if (error instanceof ViewerError)
    return diagnostic(error, `Jig could not confirm this. ${meaning}`);
  if (error instanceof DOMException && error.name === "AbortError")
    return `Cancelled. ${meaning}`;
  reportError(error);
  return "Could not be completed.";
}

type HostedRecoveryPhase = "pending" | "unlabelled" | "labelling";

interface HostedRecovery {
  readonly phase: HostedRecoveryPhase;
  readonly workId: string;
  readonly evidenceRevision: number;
  readonly idempotencyKey: string;
  readonly reason?: string;
  /** The attempt the dispatch named; absent where it named none. */
  readonly attempt?: number | null;
}

const HOSTED_REASON_MAX = 512;

function bounded(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

/** An attempt a kept dispatch may have named: a number, null for none, or no
 * name at all. */
function isKeptAttempt(value: unknown): value is number | null | undefined {
  return (
    value === undefined ||
    value === null ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 1)
  );
}

function readHostedRecovery(value: unknown): HostedRecovery | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { phase, workId, evidenceRevision, idempotencyKey, reason, attempt } =
    value as Record<string, unknown>;
  const validPhase =
    phase === "pending" || phase === "unlabelled" || phase === "labelling";
  const validRev =
    typeof evidenceRevision === "number" &&
    Number.isSafeInteger(evidenceRevision) &&
    evidenceRevision >= 1;
  const validReason =
    reason === undefined ||
    (typeof reason === "string" && reason.length <= HOSTED_REASON_MAX);
  if (
    !validPhase ||
    !validRev ||
    !validReason ||
    !isKeptAttempt(attempt) ||
    !bounded(workId, 256) ||
    !bounded(idempotencyKey, 128)
  )
    return undefined;
  return {
    phase,
    workId,
    evidenceRevision,
    idempotencyKey,
    ...(reason === undefined ? {} : { reason }),
    ...(attempt === undefined ? {} : { attempt }),
  };
}

function hostedRecoveryFor(
  row: DispatchRow,
  phase: HostedRecoveryPhase,
  idempotencyKey: string,
  reason?: string,
): HostedRecovery {
  return {
    phase,
    workId: row.workId,
    evidenceRevision: row.evidenceRevision,
    idempotencyKey,
    ...shownAttempt(row),
    ...(reason === undefined
      ? {}
      : {
          reason:
            reason.length <= HOSTED_REASON_MAX
              ? reason
              : reason.slice(0, HOSTED_REASON_MAX),
        }),
  };
}

export function hostedConfirmationChanged(
  confirmed: {
    readonly target: string;
    readonly write: string;
    readonly warning: string | undefined;
    readonly sender: { readonly login: string; readonly revision: string };
  },
  again: {
    readonly target: string;
    readonly write: string;
    readonly warning: string | undefined;
    readonly sender: { readonly login: string; readonly revision: string };
  },
): boolean {
  return (
    again.target !== confirmed.target ||
    again.write !== confirmed.write ||
    again.warning !== confirmed.warning ||
    again.sender.login !== confirmed.sender.login ||
    again.sender.revision !== confirmed.sender.revision
  );
}

export interface Sender {
  readonly login: string;
  readonly dispatchTo: string;
  readonly revision: string;
}

export interface HostedDispatchRecovery {
  readonly kind: "dispatch";
  readonly subject: string;
  readonly sender: Sender;
  readonly target: string;
  readonly place: Place;
  readonly hosted?: HostedRecovery;
}

export function isSender(value: unknown): value is Sender {
  if (typeof value !== "object" || value === null) return false;
  const who = value as Record<string, unknown>;
  return (
    typeof who.login === "string" &&
    typeof who.dispatchTo === "string" &&
    typeof who.revision === "string"
  );
}

export function readDispatchRecovery(
  read: Record<string, unknown>,
): HostedDispatchRecovery | undefined {
  const hosted =
    read.hosted === undefined ? undefined : readHostedRecovery(read.hosted);
  if (read.hosted !== undefined && !hosted) return undefined;
  return {
    kind: "dispatch",
    subject: read.subject as string,
    sender: read.sender as Sender,
    target: read.target as string,
    place: read.place as Place,
    ...(hosted ? { hosted } : {}),
  };
}

export function hostedDispatchRecovery(
  attempt: {
    readonly subject: string;
    readonly sender: Sender;
    readonly target: string;
    readonly place: Place;
    readonly row: DispatchRow;
  },
  phase: HostedRecoveryPhase,
  idempotencyKey: string,
  reason?: string,
): HostedDispatchRecovery {
  return {
    kind: "dispatch",
    subject: attempt.subject,
    sender: attempt.sender,
    target: attempt.target,
    place: attempt.place,
    hosted: hostedRecoveryFor(attempt.row, phase, idempotencyKey, reason),
  };
}

export function savedHostedDispatchRecovery(
  state: "unknown" | "writing" | "hub-unknown" | "unlabelled",
  attempt: {
    readonly subject: string;
    readonly sender: Sender;
    readonly target: string;
    readonly place: Place;
    readonly row: DispatchRow;
    readonly idempotencyKey?: string | undefined;
    readonly recovery?: HostedDispatchRecovery | undefined;
  },
  extra: {
    readonly idempotencyKey?: string | undefined;
    readonly reason?: string | undefined;
    readonly labelUncertain?: boolean | undefined;
  },
): HostedDispatchRecovery | undefined {
  const key =
    state === "hub-unknown" ? extra.idempotencyKey : attempt.idempotencyKey;
  if (!key) return attempt.recovery;
  if (state === "hub-unknown")
    return hostedDispatchRecovery(attempt, "pending", key, extra.reason);
  if (state === "unlabelled")
    return hostedDispatchRecovery(
      attempt,
      extra.labelUncertain ? "labelling" : "unlabelled",
      key,
      extra.reason,
    );
  return attempt.recovery ?? hostedDispatchRecovery(attempt, "pending", key);
}

export function restoredDispatchFields(recovery: HostedDispatchRecovery) {
  const { hosted } = recovery;
  return {
    kind: "dispatch" as const,
    place: recovery.place,
    ...(hosted
      ? {
          hosted: true as const,
          idempotencyKey: hosted.idempotencyKey,
          row: {
            workId: hosted.workId,
            evidenceRevision: hosted.evidenceRevision,
            ...(hosted.attempt === undefined
              ? { attemptUnnamed: true }
              : hosted.attempt === null
                ? {}
                : { attempt: hosted.attempt }),
          } as unknown as ViewerRowUpdate,
        }
      : { row: {} as unknown as ViewerRowUpdate }),
  };
}

export const LINEAR_LABEL_UNCONFIRMED =
  "Jig could not confirm the Linear pickup label. Check the configured label and the Linear key permissions on the hub.";

export function restoredHostedFields(hosted: HostedRecovery, linear?: true) {
  if (hosted.phase === "pending")
    return {
      state: "hub-unknown" as const,
      idempotencyKey: hosted.idempotencyKey,
      reason:
        hosted.reason ??
        "Jig did not confirm dispatch before this page closed.",
    };
  if (hosted.phase === "labelling")
    return {
      state: "unlabelled" as const,
      reason:
        hosted.reason ??
        "GitHub's answer did not arrive before this page closed.",
      labelUncertain: true as const,
    };
  return {
    state: "unlabelled" as const,
    reason:
      hosted.reason ??
      (linear
        ? LINEAR_LABEL_UNCONFIRMED
        : "The pickup label was not added on GitHub."),
    labelUncertain: false as const,
  };
}

export function buildHostedPrepared(
  row: ViewerRowUpdate,
  place: Place,
  subject: string,
  idempotencyKey: string,
  account: Account | undefined,
) {
  const label = place.pickup?.label;
  const hosted = hostedIssue(row);
  // GitHub's account has no part in the issue of another tracker.
  const sender = hosted ? account : undefined;
  return {
    kind: "dispatch" as const,
    hosted: true as const,
    idempotencyKey,
    subject,
    sender: sender
      ? {
          login: sender.login,
          dispatchTo: sender.dispatchTo,
          revision: sender.revision,
        }
      : { login: "", dispatchTo: "", revision: "" },
    row,
    place,
    target: hosted
      ? `${place.repo} #${place.number}`
      : `${row.issueKey} · ${place.repo}`,
    write: place.linear
      ? "Dispatch through Jig and add the configured Linear pickup label if permitted"
      : hostedDispatchSummary(label, sender?.login),
    warning:
      label && !sender
        ? `No unlocked token answers for ${place.repo.split("/")[0]}. Jig will dispatch without adding ${label} on GitHub.`
        : undefined,
    requests: 0,
  };
}
