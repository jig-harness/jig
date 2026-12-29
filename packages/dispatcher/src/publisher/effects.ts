// Scope: what the publisher needs of the host's effect ledger. The ledger asks
// the hub to admit an effect, writes the spent marker before it hands it over,
// and tells the hub how it ended. It hands each effect over at most once.
import type { ShownPull } from "./forge.ts";
import type { EffectReconcileRequest } from "@jig/protocol/contract";

type Reported = EffectReconcileRequest["payload"];
export type AppliedProof = Extract<
  Reported,
  { resolution: "confirmed-applied" }
>["appliedProof"];
export type RefusalProof = Extract<
  Reported,
  { resolution: "definite-refusal" }
>["refusalProof"];

/** The attempt as the last claim or renewal described it. */
export interface AttemptLease {
  readonly workId: string;
  readonly attempt: number;
  readonly leaseId: string;
  readonly grantRevision: number;
  readonly evidenceRevision: number;
}

export type PublishEffect =
  | {
      readonly effectKind: "git.push";
      readonly target: {
        readonly repo: string;
        readonly branch: string;
        /** Where the branch is now, or null when it must not exist. */
        readonly expectedHeadSha: string | null;
        readonly expectedNewHeadSha: string;
        readonly publicationDecisionId?: string;
        readonly patchDigest: string;
        readonly bindingAuthorityGeneration: number;
      };
    }
  | {
      readonly effectKind: "forge.write";
      readonly target: {
        readonly action: "pr-open";
        readonly repo: string;
        readonly baseBranch: string;
        readonly headBranch: string;
        readonly titleDigest: string;
        readonly bodyDigest: string;
        readonly bindingAuthorityGeneration: number;
      };
    }
  | {
      readonly effectKind: "forge.write";
      readonly target: ThreadTarget;
    }
  | {
      readonly effectKind: "tracker.write";
      readonly target: TrackerTarget;
    };

/** One answer to a review thread. */
export interface ThreadTarget {
  readonly action: "reply-thread" | "resolve-thread";
  readonly repo: string;
  readonly prNumber: number;
  readonly threadId: string;
  readonly threadRevision: number;
  readonly bodyDigest: string;
  readonly publicationDecisionId?: string;
  readonly bindingAuthorityGeneration: number;
}

/** One thing written to a tracker (follow-up settlement or pickup claim). */
export type TrackerTarget = {
  /** The forge or tracker organization and issue ID, as the hub names them. */
  readonly sourceInstanceId: string;
  readonly itemId: string;
  readonly bindingAuthorityGeneration: number;
} & (
  | {
      readonly action: "create-followup";
      readonly titleDigest: string;
      readonly bodyDigest: string;
    }
  | {
      readonly action: "comment" | "operator-comment";
      readonly bodyDigest: string;
    }
  | {
      readonly action: "park-issue";
      readonly targetState: string;
      readonly removeLabels: string[];
      readonly bodyDigest: string;
    }
  | {
      readonly action: "state-transition";
      readonly targetState: string;
      readonly removeLabels?: string[];
      readonly bodyDigest: string;
    }
  | {
      readonly action: "assign";
      readonly assignee: string;
      readonly bodyDigest: string;
    }
);

export type HandedOver =
  | { readonly applied: AppliedProof }
  | { readonly refused: RefusalProof };

export type EffectOutcome =
  | {
      readonly state: "applied" | "refused" | "absent" | "running";
      readonly proof: object;
      /** The hub has recorded this outcome. */
      readonly reported: boolean;
    }
  | {
      readonly state: "not-started" | "uncertain";
      readonly code: string;
      readonly reported: boolean;
    }
  | { readonly state: "waiting-for-person"; readonly tries: number };

export interface PublisherEffects {
  /** Make one effect of the attempt. A repeated call returns what is known of
   * the first one and hands nothing over again. If `handOver` throws, nobody
   * knows how it ended. If the read-only check throws, the ledger burns the
   * unused admission before handing anything over. */
  perform(
    lease: AttemptLease,
    effect: PublishEffect,
    handOver: () => Promise<HandedOver>,
    beforeHandOver?: () => Promise<void>,
    beforeReserve?: () => Promise<void>,
  ): Promise<EffectOutcome>;
}

/** What was seen at the destination, as the proof of a write that arrived. */
export const appliedProofs = (now: () => number) => ({
  openedAs: ({ number, pullRequest }: ShownPull): AppliedProof => ({
    kind: "forge-write-applied",
    forgeRecordId: String(number),
    pullRequest,
    observedAtMs: now(),
  }),
  wroteAs: (id: string): AppliedProof => ({
    kind: "forge-write-applied",
    forgeRecordId: id,
    observedAtMs: now(),
  }),
  wroteAt: (revision: number): AppliedProof => ({
    kind: "tracker-write-applied",
    trackerRevision: revision,
    observedAtMs: now(),
  }),
});
