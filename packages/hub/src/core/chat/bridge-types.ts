// Scope: types and ports for OP-EXT-02 (`chat.slack.action`), the outbound
// Slack Socket Mode action bridge (ADR-0022). Strictly separate from the
// OP-EXT-01 read-only notification path.
import type { Outcome } from "../outcome.ts";
import type {
  Awaitable,
  LiveViewerGrant,
  ViewerResult,
} from "../viewer/ports.ts";
import type { RequestReceipt } from "../viewer/work-requests.ts";

/** Pinned Slack application and workspace identity verified on every envelope. */
export interface SlackBridgeConfig {
  readonly instanceId: string;
  readonly appId: string;
  readonly teamId: string;
  readonly enterpriseId: string | null;
  /** Named bridge identity for ADR-0022 request attribution; never impersonates a person directly. */
  readonly bridgeIdentity: string;
  /** Slack Socket Mode acknowledgement deadline in milliseconds (default 3,000 ms). */
  readonly ackDeadlineMs?: number;
  /** End-to-end request processing deadline in milliseconds (default 5,000 ms). */
  readonly actionDeadlineMs?: number;
}

/** Verified workspace-member traits extracted from a Slack interaction payload. */
export interface SlackActor {
  readonly chatUserId: string;
  /** Team the user belongs to; must match the pinned `teamId` (rejects shared-channel outsiders). */
  readonly userTeamId: string;
  readonly isGuest?: boolean;
  readonly isRestricted?: boolean;
  readonly isUltraRestricted?: boolean;
  readonly isBot?: boolean;
}

/** Checked work-control action routed through `OP-VIEW-09`–`OP-VIEW-12`. */
export type SlackWorkAction =
  | {
      readonly kind: "work.retry";
      readonly repoId: string;
      readonly workId: string;
      readonly expectedEvidenceRevision: number;
      /** The attempt that ended. A retry that names none starts nothing. */
      readonly attempt?: number;
      readonly reason?: string;
    }
  | {
      readonly kind: "work.hold";
      readonly repoId: string;
      readonly workId: string;
      readonly expectedEvidenceRevision: number;
      readonly reason: string;
      readonly holdUntilAtMs?: number;
    }
  | {
      readonly kind: "work.release";
      readonly repoId: string;
      readonly workId: string;
      readonly expectedEvidenceRevision: number;
      /** The hold by its name or its short name. A release that names none
       * lifts nothing, and its reply lists what there is to name. */
      readonly holdId?: string;
      readonly reason?: string;
    }
  | {
      readonly kind: "work.stop";
      readonly repoId: string;
      readonly workId: string;
      readonly scope: "attempt" | "drive" | "stage";
      readonly stage?: "pickup" | "drive" | "followup" | "steward";
      readonly attempt?: number;
      readonly reason: string;
    };

/** Framed decision button click routed through the ADR-0022 bridge decision port. */
export interface SlackDecisionAction {
  readonly kind: "decision.answer";
  readonly repoId: string;
  readonly workId: string;
  readonly expectedEvidenceRevision: number;
  readonly decisionKey: string;
  readonly digest: string;
  readonly occurrence: string;
  readonly option: string;
  readonly guarded?: boolean;
  readonly confirmed?: boolean;
  readonly attested?: boolean;
}

export type SlackActionPayload = SlackWorkAction | SlackDecisionAction;

/** One interactive event delivered over Slack Socket Mode. */
export interface SlackInteractionEnvelope {
  /** Socket Mode transport envelope ID used for the 3s Socket Mode acknowledgement. */
  readonly envelopeId: string;
  /** Stable Slack trigger/interaction ID; deduplicates redeliveries across envelopes. */
  readonly interactionId: string;
  readonly appId: string;
  readonly teamId: string;
  readonly enterpriseId: string | null;
  readonly channelId?: string;
  readonly responseUrl?: string;
  readonly actor: SlackActor;
  readonly action: SlackActionPayload;
}

/** Attribution recorded beside every bridge-submitted request (ADR-0022). */
export interface ChatActionAttribution {
  readonly via: "chat";
  readonly bridgeIdentity: string;
  readonly workspaceId: string;
  readonly enterpriseId: string | null;
  readonly chatUserId: string;
  readonly forgeLogin: string;
  readonly principalId: string;
  readonly interactionId: string;
}

/** Receipt returned by a verified decision answer through the bridge port. */
export interface DecisionAnswerReceipt {
  readonly requestId: string;
  readonly workId: string;
  readonly decisionKey: string;
  readonly option: string;
  readonly recordedAtMs: number;
}

export type ChatActionReceipt =
  | {
      readonly kind: "work-request";
      readonly requestKind: SlackWorkAction["kind"];
      readonly idempotencyKey: string;
      readonly receipt: RequestReceipt;
      readonly attribution: ChatActionAttribution;
    }
  | {
      readonly kind: "decision-answer";
      readonly idempotencyKey: string;
      readonly receipt: DecisionAnswerReceipt;
      readonly attribution: ChatActionAttribution;
    };

export const BRIDGE_FAILURE_CODES = [
  "unauthorized",
  "outside-scope",
  "stale-revision",
  "key-reused",
  "work-stopped",
  "budget-exhausted",
  "grant-stale",
  "confirmation-required",
  "invalid-request",
  "deadline-passed",
  "recovery-paused",
  "store-unavailable",
  "not-found",
  "hub-busy",
  "internal-defect",
] as const;

export type BridgeFailureCode = (typeof BRIDGE_FAILURE_CODES)[number];

export interface BridgeFailureEvidence {
  readonly reason: string;
  readonly acknowledged: boolean;
}

export type BridgeActionOutcome = Outcome<
  {
    readonly acknowledged: boolean;
    readonly result: ChatActionReceipt;
  },
  BridgeFailureCode,
  BridgeFailureEvidence
>;

/**
 * Stand-in directory port for live rights and grants (wired to A6 `#3532` once
 * live directory grants land).
 */
export interface ChatActorDirectory {
  resolveGrant(
    input: {
      readonly instanceId: string;
      readonly principalId: string;
      readonly forgeLogin: string;
    },
    signal: AbortSignal,
  ): Awaitable<ViewerResult<LiveViewerGrant>>;
}

/**
 * Port for ADR-0022 named bridge decision comments, deduplicated by `idempotencyKey`.
 *
 * Buttons carry no authority: implementations MUST verify whether the target
 * decision class is attested or guarded against authoritative Hub state rather
 * than trusting `action.attested` or `action.guarded` flags carried in button JSON.
 * They MUST also resolve the repository of `action.workId` from Hub state and
 * refuse with `not-found` unless `grant.repositories` holds it. The bridge narrows
 * that list to the one repository the action names, as it does for work requests.
 */
export interface BridgeDecisionPort {
  submitAnswer(
    input: {
      readonly idempotencyKey: string;
      readonly action: SlackDecisionAction;
      readonly attribution: ChatActionAttribution;
      readonly grant: LiveViewerGrant;
    },
    signal: AbortSignal,
  ): Awaitable<ViewerResult<DecisionAnswerReceipt>>;
}

/**
 * Optional live Slack membership check (e.g., `users.info` in `#3832`).
 * Slack Socket Mode `block_actions` and `slash_commands` payloads omit
 * `is_restricted`, `is_ultra_restricted`, and `is_bot`, so live deployments
 * supply this port to verify full non-bot workspace membership on every action.
 */
export interface SlackUserMembershipVerifier {
  verifyMember(
    input: {
      readonly teamId: string;
      readonly enterpriseId: string | null;
      readonly chatUserId: string;
    },
    signal: AbortSignal,
  ): Awaitable<
    Outcome<
      {
        readonly userTeamId: string;
        readonly isGuest: boolean;
        readonly isRestricted: boolean;
        readonly isUltraRestricted: boolean;
        readonly isBot: boolean;
      },
      "unauthorized" | "dependency-unavailable"
    >
  >;
}

/** Retention classification for durable Slack interaction journal entries. */
export const CHAT_INTERACTION_RETENTION = {
  classification: "operational-deduplication-journal",
  containsPersonalData: true,
  fields: ["actor", "action", "receipt.attribution"],
  /** Pending input is cleared upon settlement; settled rows expire after 7 days or on subject erasure. */
  defaultSettledRetentionMs: 7 * 24 * 60 * 60 * 1000,
} as const;

/**
 * Validated interaction input persisted before acknowledgement so crash
 * recovery can resume an acknowledged interaction. Secret `responseUrl` is
 * never persisted.
 */
export interface PersistedInteractionInput {
  readonly envelopeId: string;
  readonly interactionId: string;
  readonly appId: string;
  readonly teamId: string;
  readonly enterpriseId: string | null;
  readonly channelId?: string;
  readonly actor: SlackActor;
  readonly action: SlackActionPayload;
}

/** Result of recovering one acknowledged pending interaction after a crash. */
export interface RecoveredInteractionResult {
  readonly interactionId: string;
  readonly outcome: BridgeActionOutcome;
}

/** Durable pre-ack interaction admission record (prevents lost clicks across crashes). */
export interface AdmittedInteraction {
  readonly workspaceId: string;
  readonly interactionId: string;
  readonly payloadDigest: string;
  readonly status: "pending" | "done" | "refused";
  readonly admittedAtMs: number;
  /** Present while `status === "pending"` when persisted by the bridge; cleared on settlement. */
  readonly input?: PersistedInteractionInput;
  readonly receipt?: ChatActionReceipt;
  readonly refusalCode?: BridgeFailureCode;
  readonly refusalReason?: string;
}

export type AdmitInteractionResult =
  | { readonly kind: "admitted"; readonly record: AdmittedInteraction }
  | { readonly kind: "existing"; readonly record: AdmittedInteraction }
  | { readonly kind: "payload-mismatch" };

export interface ChatInteractionJournal {
  admit(
    input: {
      readonly workspaceId: string;
      readonly interactionId: string;
      readonly payloadDigest: string;
      readonly nowMs: number;
      /** Validated interaction input persisted for crash recovery until settlement. */
      readonly input?: PersistedInteractionInput;
    },
    signal: AbortSignal,
  ): Awaitable<Outcome<AdmitInteractionResult, "store-unavailable">>;
  /**
   * Persist the final outcome (`pending -> done | refused`) and clear persisted
   * pending input. A `done` receipt is final. It also replaces a refusal,
   * because the Hub recorded the request even if a concurrent redelivery was
   * refused first.
   */
  settle(
    input: {
      readonly workspaceId: string;
      readonly interactionId: string;
      readonly status: "done" | "refused";
      readonly receipt?: ChatActionReceipt;
      readonly refusalCode?: BridgeFailureCode;
      readonly refusalReason?: string;
    },
    signal: AbortSignal,
  ): Awaitable<Outcome<void, "store-unavailable">>;
  /** Scan acknowledged pending interactions for crash recovery, oldest first. */
  listPending(
    input: {
      readonly workspaceId: string;
      readonly limit?: number;
    },
    signal: AbortSignal,
  ): Awaitable<Outcome<readonly AdmittedInteraction[], "store-unavailable">>;
  /** Delete settled entries admitted at or before `settledBeforeMs`; pending rows stay intact. */
  pruneSettled(
    input: {
      readonly workspaceId: string;
      readonly settledBeforeMs: number;
      readonly limit?: number;
    },
    signal: AbortSignal,
  ): Awaitable<Outcome<number, "store-unavailable">>;
  /** Execute subject erasure for journal rows referencing the given chat user and/or principal. */
  eraseSubject(
    input: {
      readonly workspaceId?: string;
      readonly chatUserId?: string;
      readonly principalId?: string;
    },
    signal: AbortSignal,
  ): Awaitable<Outcome<number, "store-unavailable">>;
}

/** Outbound Socket Mode ack + private reply callbacks provided by the transport adapter. */
export interface SlackInteractionResponder {
  /** Return `false` when the ack could not be sent (for example, socket already closed). */
  ack(envelopeId: string, signal: AbortSignal): Awaitable<boolean | undefined>;
  replyPrivate?(
    input: {
      readonly envelope: SlackInteractionEnvelope;
      readonly ok: boolean;
      readonly text: string;
      readonly code?: BridgeFailureCode;
      readonly requestId?: string;
    },
    signal: AbortSignal,
  ): Awaitable<void>;
}
