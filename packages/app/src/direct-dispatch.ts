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
import type { Account } from "./credential-vault.ts";
import {
  GitHubError,
  gitHubReason,
  type GitHubTarget,
  isGitHubRepositoryId,
} from "./github.ts";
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
};

export function isPlace(value: unknown): value is Place {
  if (typeof value !== "object" || value === null) return false;
  const read = value as Record<string, unknown>;
  return (
    typeof read.repo === "string" &&
    typeof read.number === "number" &&
    typeof read.id === "string" &&
    typeof read.pull === "boolean" &&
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
    ref.trackerInstanceId === "github.com" &&
    isGitHubRepositoryId(ref.namespace) &&
    ref.issueId === ref.issueKey &&
    row.workId === `issue:github.com:${ref.namespace}:${ref.issueId}`
  );
}

export function issuePlace(ref: IssueDependencyRef): Place | undefined {
  const number = issueNumber(ref);
  return number === undefined ||
    !/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(ref.namespace)
    ? undefined
    : { repo: ref.namespace, number, id: ref.issueId, pull: false };
}

export function dispatchPlace(
  row: ViewerRowUpdate,
  label?: string,
): Place | undefined {
  const ref = row.issueRef;
  if (!ref) return undefined;
  if (!hostedIssue(row)) return issuePlace(ref);
  const number = issueNumber(ref);
  if (number === undefined) return undefined;
  return {
    repo: row.repoId,
    number,
    id: ref.issueId,
    pull: false,
    ...(label ? { pickup: { repositoryId: ref.namespace, label } } : {}),
  };
}

export function sameIssue(
  a: IssueDependencyRef,
  b: IssueDependencyRef,
): boolean {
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

function hostedWaiting(row: ViewerRowUpdate): boolean {
  return (
    row.state === "waiting" &&
    (!row.hostId || !row.linkedPulls?.length) &&
    !row.blockerKinds?.includes("human-decision")
  );
}

export function activeWork(row: ViewerRowUpdate): string | undefined {
  if (
    row.state === "stopped" ||
    row.driveState === "stopped" ||
    row.driveState === "held" ||
    row.blockerKinds?.some((kind) => kind === "stopped" || kind === "hold")
  )
    return "A stop or hold is active on this issue.";
  if (
    row.prNumber !== undefined ||
    row.driveState !== undefined ||
    row.linkedPulls?.some(({ state }) => state === "open")
  )
    return "Work on this issue has already started.";
  const waiting = hostedIssue(row)
    ? hostedWaiting(row)
    : row.workflowState === "queued" || row.workflowState === "backlogged";
  return waiting ? undefined : "This issue is not waiting to start.";
}

function hostedDispatchFault(
  row: ViewerRowUpdate,
  state: LiveState,
): string | undefined {
  const { authority } = state;
  if (!authority?.capabilities.includes("work.operate"))
    return "Your Hub grant does not allow dispatch.";
  if (state.view?.health.quarantineActive)
    return "The Hub is in recovery quarantine.";
  if (!row.issueLabels) return "Issue labels are unknown.";
  if (row.issueLabels.includes("jig:hold"))
    return "A stop or hold is active on this issue.";
  return authority.githubPickupLabel &&
    row.issueLabels.includes(authority.githubPickupLabel)
    ? "This issue already has the pickup label."
    : undefined;
}

/** Why the Hub's evidence does not let this issue be dispatched. */
export function dispatchFault(
  row: ViewerRowUpdate,
  state: LiveState,
): string | undefined {
  const { issueRef } = row;
  if (!issueRef || issueRef.issueKey !== row.issueKey)
    return "This issue's identity is not verified.";
  const hosted = hostedIssue(row);
  const hostedFault = hosted ? hostedDispatchFault(row, state) : undefined;
  if (hostedFault) return hostedFault;
  if (!dispatchPlace(row, state.authority?.githubPickupLabel))
    return "Dispatch from the browser supports GitHub issues only.";
  if (row.blockedBy === undefined) return "Dependencies are unknown.";
  const open = openDependencies(row, state);
  if (open.length) return `Blocked by ${open.join(", ")}.`;
  if (row.blockerKinds?.includes("dependency-blocked"))
    return "A dependency still blocks this issue.";
  const active = activeWork(row);
  if (active) return active;
  if (hosted) return undefined;
  if (row.assignee === undefined) return "Assignment is unknown.";
  return row.assignee === null
    ? undefined
    : `Already assigned to ${row.assignee}.`;
}

const HUB_DISPATCH_REASONS: Readonly<Record<string, string>> = {
  "work-stopped": "A stop or hold is active on this issue.",
  "effect-forbidden": "An open dependency blocks this issue.",
  "outside-scope": "Your Hub grant does not allow dispatch.",
  "quarantine-active": "The Hub is in recovery quarantine.",
  "exclusivity-held": "Work on this issue is already offered or started.",
  "attempt-closed": "This issue is closed or already completed.",
  "budget-exhausted": "This issue has no attempts remaining.",
  "stale-revision": "The issue changed before dispatch. Review it again.",
  "dependency-unavailable":
    "The Hub cannot dispatch this issue right now (no eligible host or unreadable source).",
  "not-found": "The Hub could not find this issue.",
  "csrf-failed": "The browser session check failed. Reload and try again.",
};

function hubDispatchReason(error: unknown): string {
  if (error instanceof ViewerError) {
    const known = HUB_DISPATCH_REASONS[error.code];
    if (known) return known;
  }
  return diagnostic(error, "The Hub refused dispatch.");
}

/** Confirmation text describing what direct dispatch will send. */
function hostedDispatchSummary(
  label: string | undefined,
  login: string | undefined,
): string {
  if (label && login)
    return `Dispatch through the Hub, then add label ${label} as ${login}`;
  if (label)
    return `Dispatch through the Hub (label ${label} will not be added without an unlocked token)`;
  return "Dispatch through the Hub";
}

type HubDispatchStep =
  | { readonly ok: true }
  | { readonly ok: false; readonly refused: true; readonly reason: string }
  | { readonly ok: false; readonly refused: false; readonly reason: string };

/** Step 1 of ADR-0023 v1.2: send `work.dispatch` directly to the Hub. */
export async function runHubDispatch(
  viewer: LiveViewer,
  row: Pick<ViewerRowUpdate, "workId" | "evidenceRevision">,
  idempotencyKey: string,
  signal: AbortSignal,
): Promise<HubDispatchStep> {
  try {
    await viewer.change(
      "work.dispatch",
      {
        workId: row.workId,
        expectedEvidenceRevision: row.evidenceRevision,
        idempotencyKey,
      },
      signal,
    );
    return { ok: true };
  } catch (error) {
    return error instanceof ViewerRefusal
      ? { ok: false, refused: true, reason: hubDispatchReason(error) }
      : {
          ok: false,
          refused: false,
          reason: diagnostic(error, "The Hub did not confirm dispatch."),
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
 * acceptance, reusing the person's existing browser token. */
export async function runPickupLabel(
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
    if (!live.labels?.includes(place.pickup.label)) {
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
    return diagnostic(error, `The Hub could not confirm this. ${meaning}`);
  if (error instanceof DOMException && error.name === "AbortError")
    return `Cancelled. ${meaning}`;
  reportError(error);
  return "Could not be completed.";
}

export function buildHostedPrepared(
  row: ViewerRowUpdate,
  place: Place,
  subject: string,
  idempotencyKey: string,
  account: Account | undefined,
) {
  const label = place.pickup?.label;
  return {
    kind: "dispatch" as const,
    hosted: true as const,
    idempotencyKey,
    subject,
    sender: account
      ? {
          login: account.login,
          dispatchTo: account.dispatchTo,
          revision: account.revision,
        }
      : { login: "", dispatchTo: "", revision: "" },
    row,
    place,
    target: `${place.repo} #${place.number}`,
    write: hostedDispatchSummary(label, account?.login),
    warning:
      label && !account
        ? `No unlocked token answers for ${place.repo.split("/")[0]}. The Hub will dispatch without adding ${label} on GitHub.`
        : undefined,
    requests: 0,
  };
}
