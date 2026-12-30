// Scope: what an attempt asks of the tracker that its issue came from, the same
// for Linear and for Jira. An issue of GitHub's needs none of it: a pickup there
// writes nothing before its agent runs.
import { issueSourceKind } from "@jig/protocol/source-kind";
import type { HostPorts } from "./attempt.ts";
import type { ReadLinearIssue } from "./followup.ts";
import type { Grant } from "./hub.ts";
import type { JiraClaimRecord } from "./jira-claim.ts";
import {
  type ClaimRecord,
  type ClaimUndoLease,
  trackerKind,
} from "./linear-claim.ts";
import { ProgramFailed } from "./process.ts";
import type { Offer } from "./slot.ts";

/** What a claim leaves on disk. Each tracker has fields of its own. */
export type HeldClaim = ClaimRecord & JiraClaimRecord;

/** How taking a claim back ended, when the attempt does not end as it would
 * have without a claim. */
type Undone =
  /** The agent may still run. This process looks again. */
  | "worker-exit-pending"
  /** This process ends first, or the Hub did not take what it was told while
   * the lease held. The next process goes on from the slot. */
  | "unsettled"
  /** Something of the claim stands. The Hub knows, and keeps the issue until a
   * person has looked. */
  | "refused";

/** How the lease ends then. Undefined keeps the slot on disk. */
export const endAfterUndo = {
  "worker-exit-pending": undefined,
  unsettled: undefined,
  refused: "completed",
} as const satisfies Record<Undone, string | undefined>;

/** Take back the attempt's claim while it still has the lease. A shutdown
 * without exit proof leaves recovery to try again. */
export type UndoClaim = (
  ended: AbortSignal,
  lease?: ClaimUndoLease,
) => Promise<Undone | undefined>;

export interface TrackerPort {
  readonly readIssue: ReadLinearIssue;
  readonly claim: (
    offer: Offer,
    grant: Grant,
    signal: AbortSignal,
    record?: HeldClaim,
    save?: () => void,
  ) => Promise<void>;
  /** Whether the claim still stands, asked once and right before a launch is
   * handed over, while the host's other effects wait. Throws when it does not,
   * and `LookAgain` when this one look could not tell. Then `claim` is asked
   * again, which waits for the answer. */
  readonly lastLook?: (grant: Grant) => Promise<void>;
  /** The attempt is over for this host, however it ended. */
  readonly over?: (grant: Grant) => void;
  /** Take the claim back, and log what it leaves on the issue. */
  readonly undoClaim: (
    grant: Grant,
    record: HeldClaim,
    ended: AbortSignal,
    lease?: ClaimUndoLease,
    offer?: Offer,
  ) => ReturnType<UndoClaim>;
}

/** One look right before the launch could not tell whether the claim stands. */
export class LookAgain extends ProgramFailed {}

type Ports = Pick<HostPorts, "linear" | "jira">;

/** The tracker of an issue that this build supports, if this host serves it. */
export function trackerOf(ports: Ports, workId: string) {
  const kind = trackerKind(workId);
  return kind === "linear" || kind === "jira" ? ports[kind] : undefined;
}

/** The same for a claim that an earlier release may have left: what this build
 * supports does not matter for taking one back. */
export function trackerOfClaim(ports: Ports, workId: string) {
  const kind: string | undefined = issueSourceKind(workId);
  return kind === "linear" || kind === "jira" ? ports[kind] : undefined;
}

/** What a pickup does with its tracker before and after it reads the issue. */
export function claimSteps(
  tracker: TrackerPort,
  offer: Offer,
  grant: Grant,
  save: (claim: HeldClaim) => void,
) {
  const claim: HeldClaim = {};
  const { lastLook } = tracker;
  return {
    claim,
    beforeRead: (signal: AbortSignal) =>
      tracker.claim(offer, grant, signal, claim, () => save(claim)),
    ...(lastLook ? { lastLook: () => lastLook(grant) } : {}),
    undoClaim: ((ended, lease) =>
      tracker.undoClaim(grant, claim, ended, lease, offer)) satisfies UndoClaim,
  };
}
