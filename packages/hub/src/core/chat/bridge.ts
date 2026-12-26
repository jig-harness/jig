// Scope: OP-EXT-02 (`chat.slack.action`) Slack Socket Mode action bridge
// (ADR-0022). Verifies workspace, enterprise, app, membership, linked forge
// identity (`chat-link`) and live actor rights (`ChatActorDirectory`), admits
// each interaction durably before acknowledging within Slack's 3s budget, and
// turns each verified interaction—including redeliveries—into exactly one
// checked Hub request receipt.
import { type HubClock, startDeadline } from "../clock.ts";
import { type Outcome, failed, ok } from "../outcome.ts";
import { sha256 } from "../viewer/authority.ts";
import type { LiveViewerGrant } from "../viewer/ports.ts";
import { rightsRefusal, type WorkRequests } from "../viewer/work-requests.ts";
import {
  CHAT_INTERACTION_RETENTION,
  type AdmittedInteraction,
  type BridgeActionOutcome,
  type BridgeDecisionPort,
  type BridgeFailureCode,
  type ChatActionReceipt,
  type ChatActorDirectory,
  type ChatInteractionJournal,
  type PendingInteractionCursor,
  type RecoveredInteractionResult,
  type SlackBridgeConfig,
  type SlackDecisionAction,
  type SlackInteractionEnvelope,
  type SlackInteractionResponder,
  type SlackUserMembershipVerifier,
} from "./bridge-types.ts";
import {
  buildAttribution,
  canonicalInteractionPayload,
  checkGrantPrincipal,
  checkRepoScope,
  escapeSlackReply,
  mapViewerFailure,
  recordedReply,
  refusedReply,
  toPersistedInteractionInput,
  toViewerAccess,
  toWorkRequest,
  validateActionShape,
  validateActorMembership,
  validateEnvelopeOrigin,
  type ValidationResult,
} from "./bridge-validate.ts";
import type { ChatIdentityLink, ChatLinkStore } from "./links.ts";

const DEFAULT_ACK_DEADLINE_MS = 3_000;
const DEFAULT_ACTION_DEADLINE_MS = 5_000;
const DEFAULT_RECOVERY_PAGE_SIZE = 100;
const MAX_RECOVERY_PER_PASS = 500;
const DEFAULT_RECOVERY_RETRY_BASE_MS = 1_000;
const DEFAULT_RECOVERY_RETRY_MAX_MS = 60_000;
const DEFAULT_RETENTION_BATCH_LIMIT = 100;
const MAX_RETENTION_BATCHES_PER_PASS = 5;

function recoveryRetryDelayMs(attempts: number): number {
  const exponent = Math.min(Math.max(0, attempts), 6);
  return Math.min(
    DEFAULT_RECOVERY_RETRY_MAX_MS,
    DEFAULT_RECOVERY_RETRY_BASE_MS * 2 ** exponent,
  );
}

export interface SlackActionBridgeOptions {
  readonly config: SlackBridgeConfig;
  readonly clock: HubClock;
  readonly linkStore: ChatLinkStore;
  readonly directory: ChatActorDirectory;
  readonly workRequests: WorkRequests;
  readonly journal: ChatInteractionJournal;
  readonly decisions?: BridgeDecisionPort;
  /** Required: guests, restricted users and bots are refused by a live check, never assumed absent. */
  readonly membershipVerifier: SlackUserMembershipVerifier;
  readonly onDiagnostic?: BridgeDiagnostic;
}

import {
  acknowledgeJournalPhase,
  refuseUnconfirmedAck,
  type BridgeDiagnostic,
  reportBridgeDiagnostic as reportDiagnostic,
  safeBridgeErrorCode as safeErrorCode,
  sendAckWithIntent,
} from "./bridge-ack.ts";

/** Canonical interaction idempotency key per `ordering-and-recovery.md` (workspace + interaction ID). */
export function interactionIdempotencyKey(
  workspaceId: string,
  interactionId: string,
): string {
  return `slack:${workspaceId}:${interactionId}`;
}

async function notifyPrivate(
  responder: SlackInteractionResponder,
  envelope: SlackInteractionEnvelope,
  reply: {
    readonly ok: boolean;
    readonly text: string;
    readonly code?: BridgeFailureCode;
    readonly requestId?: string;
  },
  signal: AbortSignal,
  onDiagnostic: SlackActionBridgeOptions["onDiagnostic"],
): Promise<void> {
  if (responder.replyPrivate === undefined) return;
  try {
    await responder.replyPrivate({ envelope, ...reply }, signal);
  } catch (error) {
    // Ephemeral reply delivery failure never alters the authoritative Hub receipt.
    reportDiagnostic(onDiagnostic, "reply", safeErrorCode(error));
  }
}

const TRANSIENT_FAILURE_CODES = new Set<BridgeFailureCode>([
  "store-unavailable",
  "deadline-passed",
  "hub-busy",
  "recovery-paused",
]);

export function createSlackActionBridge(options: SlackActionBridgeOptions) {
  const { config, clock, linkStore, directory, workRequests, journal } =
    options;
  const ackDeadlineMs = config.ackDeadlineMs ?? DEFAULT_ACK_DEADLINE_MS;
  const actionDeadlineMs =
    config.actionDeadlineMs ?? DEFAULT_ACTION_DEADLINE_MS;
  const settledRetentionMs =
    config.settledRetentionMs ??
    CHAT_INTERACTION_RETENTION.defaultSettledRetentionMs;

  async function settleSafely(
    input: Parameters<ChatInteractionJournal["settle"]>[0],
    signal: AbortSignal,
  ): Promise<void> {
    const settled = await journal.settle(input, signal);
    if (!settled.ok) {
      reportDiagnostic(options.onDiagnostic, "journal", settled.failure.code);
    }
  }

  async function recordSubjectSafely(
    interactionId: string,
    chatUserId: string,
    principalId: string | undefined,
    signal: AbortSignal,
  ): Promise<void> {
    const recorded = await journal.recordSubject(
      {
        workspaceId: config.teamId,
        interactionId,
        subject: {
          chatUserId,
          ...(principalId === undefined ? {} : { principalId }),
        },
      },
      signal,
    );
    if (!recorded.ok) {
      reportDiagnostic(options.onDiagnostic, "journal", recorded.failure.code);
    }
  }

  async function acknowledgeSafely(
    interactionId: string,
    phase: "confirm" | "cancel",
    signal: AbortSignal,
  ): Promise<void> {
    await acknowledgeJournalPhase(
      journal,
      config.teamId,
      interactionId,
      clock,
      phase,
      signal,
      options.onDiagnostic,
    );
  }

  async function refuseAndReply(
    envelope: SlackInteractionEnvelope,
    responder: SlackInteractionResponder,
    code: BridgeFailureCode,
    reason: string,
    acknowledged: boolean,
    signal: AbortSignal,
  ): Promise<BridgeActionOutcome> {
    await notifyPrivate(
      responder,
      envelope,
      {
        ok: false,
        code,
        text: `Refused (${code}): ${escapeSlackReply(reason)}`,
      },
      signal,
      options.onDiagnostic,
    );
    return failed(code, { reason, acknowledged });
  }

  async function settleRefusalAndReply(
    envelope: SlackInteractionEnvelope,
    responder: SlackInteractionResponder,
    code: BridgeFailureCode,
    reason: string,
    signal: AbortSignal,
    principalId?: string,
  ): Promise<BridgeActionOutcome> {
    const subject = {
      chatUserId: envelope.actor.chatUserId,
      ...(principalId === undefined ? {} : { principalId }),
    };
    if (!TRANSIENT_FAILURE_CODES.has(code)) {
      await settleSafely(
        {
          workspaceId: config.teamId,
          interactionId: envelope.interactionId,
          status: "refused",
          refusalCode: code,
          refusalReason: reason,
          subject,
        },
        signal,
      );
    } else if (principalId !== undefined) {
      await recordSubjectSafely(
        envelope.interactionId,
        envelope.actor.chatUserId,
        principalId,
        signal,
      );
    }
    return refuseAndReply(envelope, responder, code, reason, true, signal);
  }

  async function verifyLiveMembership(
    envelope: SlackInteractionEnvelope,
    signal: AbortSignal,
  ): Promise<ValidationResult> {
    // Untyped callers cannot skip the live check: no verifier means no action.
    if ((options.membershipVerifier as unknown) === undefined) {
      reportDiagnostic(options.onDiagnostic, "membership", "verifier-missing");
      return {
        ok: false,
        code: "unauthorized",
        reason: "Slack workspace membership cannot be verified in Jig.",
      };
    }
    const checked = await options.membershipVerifier.verifyMember(
      {
        teamId: config.teamId,
        enterpriseId: config.enterpriseId,
        chatUserId: envelope.actor.chatUserId,
      },
      signal,
    );
    if (!checked.ok) {
      reportDiagnostic(
        options.onDiagnostic,
        "membership",
        checked.failure.code,
      );
      return {
        ok: false,
        code:
          checked.failure.code === "unauthorized" ? "unauthorized" : "hub-busy",
        reason:
          checked.failure.code === "unauthorized"
            ? "Only full members of the configured Slack workspace may run actions."
            : "Could not verify Slack workspace membership.",
      };
    }
    return validateActorMembership(config, {
      chatUserId: envelope.actor.chatUserId,
      ...checked.value,
    });
  }

  async function resolveAuthorizedActor(
    envelope: SlackInteractionEnvelope,
    signal: AbortSignal,
  ): Promise<
    | { ok: true; link: ChatIdentityLink; grant: LiveViewerGrant }
    | {
        ok: false;
        code: BridgeFailureCode;
        reason: string;
        principalId?: string;
      }
  > {
    const membership = await verifyLiveMembership(envelope, signal);
    if (!membership.ok) return membership;

    const linkFound = await linkStore.findLink(
      {
        workspaceId: config.teamId,
        enterpriseId: config.enterpriseId,
        chatUserId: envelope.actor.chatUserId,
      },
      signal,
    );
    if (!linkFound.ok) {
      return {
        ok: false,
        code:
          linkFound.failure.code === "invalid-link"
            ? "invalid-request"
            : "store-unavailable",
        reason: "Could not read chat identity links.",
      };
    }
    const link = linkFound.value;
    if (link === undefined || link.revokedAtMs !== null) {
      return {
        ok: false,
        code: "unauthorized",
        reason:
          "Your Slack user is not linked to an active forge login in Jig.",
        ...(link === undefined ? {} : { principalId: link.principalId }),
      };
    }

    const liveGrant = await directory.resolveGrant(
      {
        instanceId: config.instanceId,
        principalId: link.principalId,
        forgeLogin: link.forgeLogin,
      },
      signal,
    );
    if (!liveGrant.ok) {
      return {
        ok: false,
        code: mapViewerFailure(liveGrant.code),
        reason: liveGrant.reason,
        principalId: link.principalId,
      };
    }

    const principalCheck = checkGrantPrincipal(liveGrant.value, clock.wallMs());
    if (!principalCheck.ok) {
      return { ...principalCheck, principalId: link.principalId };
    }

    return { ok: true, link, grant: liveGrant.value };
  }

  async function executeAction(
    envelope: SlackInteractionEnvelope,
    link: ChatIdentityLink,
    grant: LiveViewerGrant,
    idempotencyKey: string,
    signal: AbortSignal,
  ): Promise<
    | { ok: true; result: ChatActionReceipt }
    | { ok: false; code: BridgeFailureCode; reason: string }
  > {
    const attribution = buildAttribution(config, envelope, link);
    if (envelope.action.kind === "decision.answer") {
      if (options.decisions === undefined) {
        return {
          ok: false,
          code: "outside-scope",
          reason: "Decision answers are not enabled for Slack in Jig.",
        };
      }
      const answered = await options.decisions.submitAnswer(
        {
          idempotencyKey,
          action: envelope.action as SlackDecisionAction,
          attribution,
          grant: { ...grant, repositories: [envelope.action.repoId] },
        },
        signal,
      );
      if (!answered.ok) {
        return {
          ok: false,
          code: mapViewerFailure(answered.code),
          reason: answered.reason,
        };
      }
      return {
        ok: true,
        result: {
          kind: "decision-answer",
          idempotencyKey,
          receipt: answered.value,
          attribution,
        },
      };
    }

    const workRequest = toWorkRequest(envelope.action, idempotencyKey);
    const access = toViewerAccess(
      config.instanceId,
      grant,
      envelope.action.repoId,
    );
    const recorded = await workRequests.record(access, workRequest, signal, {
      attribution,
    });
    if (!recorded.ok) {
      return {
        ok: false,
        code: mapViewerFailure(recorded.code),
        reason: refusedReply(recorded, envelope.action),
      };
    }
    return {
      ok: true,
      result: {
        kind: "work-request",
        requestKind: envelope.action.kind,
        idempotencyKey,
        receipt: recorded.value,
        attribution,
      },
    };
  }

  async function replyRecorded(
    envelope: SlackInteractionEnvelope,
    responder: SlackInteractionResponder,
    result: ChatActionReceipt,
    signal: AbortSignal,
  ): Promise<BridgeActionOutcome> {
    await notifyPrivate(
      responder,
      envelope,
      {
        ok: true,
        requestId: result.receipt.requestId,
        text: recordedReply(result, envelope.action),
      },
      signal,
      options.onDiagnostic,
    );
    return ok({ acknowledged: true, result });
  }

  async function replaySettledInteraction(
    envelope: SlackInteractionEnvelope,
    responder: SlackInteractionResponder,
    record: {
      readonly status: "pending" | "done" | "refused";
      readonly receipt?: ChatActionReceipt;
      readonly refusalCode?: BridgeFailureCode;
      readonly refusalReason?: string;
    },
    { link, grant }: { link: ChatIdentityLink; grant: LiveViewerGrant },
    signal: AbortSignal,
  ): Promise<BridgeActionOutcome | null> {
    const { action } = envelope;
    // A settled answer tells of the work, so it takes today's rights again.
    if (record.status !== "pending" && action.kind !== "decision.answer") {
      const access = toViewerAccess(config.instanceId, grant, action.repoId);
      const refused = rightsRefusal(access, action.kind, action.repoId);
      if (refused !== undefined)
        return refuseAndReply(
          envelope,
          responder,
          mapViewerFailure(refused.code),
          refused.reason,
          true,
          signal,
        );
    }
    if (record.status === "done" && record.receipt !== undefined) {
      if (record.receipt.attribution.principalId !== link.principalId) {
        return refuseAndReply(
          envelope,
          responder,
          "key-reused",
          "This interaction ID already belongs to a different linked principal.",
          true,
          signal,
        );
      }
      return replyRecorded(envelope, responder, record.receipt, signal);
    }
    if (record.status === "refused") {
      return refuseAndReply(
        envelope,
        responder,
        record.refusalCode ?? "invalid-request",
        record.refusalReason ?? "This interaction was already refused.",
        true,
        signal,
      );
    }
    return null;
  }

  async function runAuthorizedInteraction(
    envelope: SlackInteractionEnvelope,
    responder: SlackInteractionResponder,
    admitted:
      | { readonly kind: "admitted" }
      | {
          readonly kind: "existing";
          readonly record: {
            readonly status: "pending" | "done" | "refused";
            readonly receipt?: ChatActionReceipt;
            readonly refusalCode?: BridgeFailureCode;
            readonly refusalReason?: string;
          };
        },
    actionDeadline: ReturnType<typeof startDeadline>,
    signal: AbortSignal,
  ): Promise<BridgeActionOutcome> {
    const authorized = await resolveAuthorizedActor(envelope, signal);
    if (!authorized.ok) {
      return settleRefusalAndReply(
        envelope,
        responder,
        authorized.code,
        authorized.reason,
        signal,
        authorized.principalId,
      );
    }
    const shapeCheck = validateActionShape(envelope.action);
    if (!shapeCheck.ok) {
      return settleRefusalAndReply(
        envelope,
        responder,
        shapeCheck.code,
        shapeCheck.reason,
        signal,
        authorized.link.principalId,
      );
    }
    const repoCheck = checkRepoScope(authorized.grant, envelope.action.repoId);
    if (!repoCheck.ok) {
      return settleRefusalAndReply(
        envelope,
        responder,
        repoCheck.code,
        repoCheck.reason,
        signal,
        authorized.link.principalId,
      );
    }
    if (admitted.kind === "existing") {
      const replayed = await replaySettledInteraction(
        envelope,
        responder,
        admitted.record,
        authorized,
        signal,
      );
      if (replayed !== null) return replayed;
    }
    if (actionDeadline.expired() || actionDeadline.aborted()) {
      await recordSubjectSafely(
        envelope.interactionId,
        envelope.actor.chatUserId,
        authorized.link.principalId,
        signal,
      );
      return failed("deadline-passed", {
        reason: "Action processing deadline expired before execution.",
        acknowledged: true,
      });
    }
    const idempotencyKey = interactionIdempotencyKey(
      config.teamId,
      envelope.interactionId,
    );
    const executed = await executeAction(
      envelope,
      authorized.link,
      authorized.grant,
      idempotencyKey,
      signal,
    );
    if (!executed.ok) {
      return settleRefusalAndReply(
        envelope,
        responder,
        executed.code,
        executed.reason,
        signal,
        authorized.link.principalId,
      );
    }
    await settleSafely(
      {
        workspaceId: config.teamId,
        interactionId: envelope.interactionId,
        status: "done",
        receipt: executed.result,
      },
      signal,
    );
    return replyRecorded(envelope, responder, executed.result, signal);
  }

  async function admitEnvelope(
    envelope: SlackInteractionEnvelope,
    ackSignal: AbortSignal,
  ) {
    const payloadDigest = await sha256(canonicalInteractionPayload(envelope));
    const persistedInput = validateActionShape(envelope.action).ok
      ? toPersistedInteractionInput(envelope)
      : undefined;
    return journal.admit(
      {
        workspaceId: config.teamId,
        interactionId: envelope.interactionId,
        payloadDigest,
        nowMs: clock.wallMs(),
        subject: { chatUserId: envelope.actor.chatUserId },
        ...(persistedInput === undefined ? {} : { input: persistedInput }),
      },
      ackSignal,
    );
  }

  function createActionScope(parentSignal: AbortSignal | undefined) {
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    if (parentSignal?.aborted) controller.abort();
    else parentSignal?.addEventListener("abort", onParentAbort, { once: true });
    const timer = setTimeout(() => controller.abort(), actionDeadlineMs);
    const deadline = startDeadline(clock, {
      allowancesMs: [actionDeadlineMs],
      signal: controller.signal,
    });
    return {
      controller,
      deadline,
      cleanup() {
        clearTimeout(timer);
        parentSignal?.removeEventListener("abort", onParentAbort);
      },
    };
  }

  async function deferTransientFailure(
    record: AdmittedInteraction,
    outcome: BridgeActionOutcome,
    signal: AbortSignal,
  ): Promise<void> {
    if (outcome.ok || !TRANSIENT_FAILURE_CODES.has(outcome.failure.code)) {
      return;
    }
    const nextAttemptAtMs =
      clock.wallMs() + recoveryRetryDelayMs(record.attempts ?? 0);
    const deferred = await journal.deferPending(
      {
        workspaceId: config.teamId,
        interactionId: record.interactionId,
        nextAttemptAtMs,
      },
      signal,
    );
    if (!deferred.ok) {
      reportDiagnostic(options.onDiagnostic, "journal", deferred.failure.code);
    }
  }

  function nextRecoveryCursor(
    batch: readonly AdmittedInteraction[],
    requestLimit: number,
  ): PendingInteractionCursor | undefined {
    const last = batch.at(-1);
    if (batch.length < requestLimit || last?.dueMs === undefined) {
      return undefined;
    }
    return { dueMs: last.dueMs, interactionId: last.interactionId };
  }

  function recoveryBounds(explicitLimit: number | undefined): {
    readonly maxItems: number;
    readonly pageSize: number;
  } {
    const maxItems =
      explicitLimit === undefined
        ? MAX_RECOVERY_PER_PASS
        : Math.max(0, Math.min(explicitLimit, MAX_RECOVERY_PER_PASS));
    const pageSize =
      explicitLimit === undefined
        ? DEFAULT_RECOVERY_PAGE_SIZE
        : Math.min(DEFAULT_RECOVERY_PAGE_SIZE, maxItems);
    return { maxItems, pageSize };
  }

  async function recoverPendingPage(
    requestLimit: number,
    dueBeforeMs: number,
    after: PendingInteractionCursor | undefined,
    listSignal: AbortSignal,
  ) {
    return journal.listPending(
      {
        workspaceId: config.teamId,
        limit: requestLimit,
        dueBeforeMs,
        ...(after === undefined ? {} : { after }),
      },
      listSignal,
    );
  }

  async function processPendingBatch(
    batch: readonly AdmittedInteraction[],
    responder: SlackInteractionResponder,
    parentSignal: AbortSignal | undefined,
    listSignal: AbortSignal,
    results: RecoveredInteractionResult[],
  ): Promise<void> {
    for (const record of batch) {
      if (parentSignal?.aborted) break;
      if (record.ackState === "acking") {
        const outcome = await refuseUnconfirmedAck(
          journal,
          config.teamId,
          record.interactionId,
          listSignal,
          options.onDiagnostic,
        );
        results.push({ interactionId: record.interactionId, outcome });
        continue;
      }
      if (record.ackState !== "acked") continue;
      const outcome = await recoverOnePending(record, responder, parentSignal);
      await deferTransientFailure(record, outcome, listSignal);
      results.push({ interactionId: record.interactionId, outcome });
    }
  }

  return {
    async handleInteraction(
      envelope: SlackInteractionEnvelope,
      responder: SlackInteractionResponder,
      callOptions?: { readonly signal?: AbortSignal },
    ): Promise<BridgeActionOutcome> {
      const actionScope = createActionScope(callOptions?.signal);
      const actionController = actionScope.controller;
      const actionDeadline = actionScope.deadline;

      const ackController = new AbortController();
      const onActionAbort = () => ackController.abort();
      if (actionController.signal.aborted) ackController.abort();
      else
        actionController.signal.addEventListener("abort", onActionAbort, {
          once: true,
        });
      const ackTimer = setTimeout(() => ackController.abort(), ackDeadlineMs);

      const ackDeadline = startDeadline(clock, {
        allowancesMs: [ackDeadlineMs],
        signal: ackController.signal,
      });

      try {
        const originCheck = validateEnvelopeOrigin(config, envelope);
        if (!originCheck.ok) {
          // Never POST to an untrusted responseUrl when app/workspace/enterprise fails verification.
          return failed(originCheck.code, {
            reason: originCheck.reason,
            acknowledged: false,
          });
        }
        const memberCheck = validateActorMembership(config, envelope.actor);
        if (!memberCheck.ok) {
          return await refuseAndReply(
            envelope,
            responder,
            memberCheck.code,
            memberCheck.reason,
            false,
            actionController.signal,
          );
        }

        const admitted = await admitEnvelope(envelope, ackController.signal);
        if (!admitted.ok) {
          return failed("store-unavailable", {
            reason: "Failed to durably admit the Slack interaction.",
            acknowledged: false,
          });
        }
        const needsAckIntent =
          admitted.value.kind === "admitted" ||
          (admitted.value.kind === "existing" &&
            admitted.value.record.status === "pending" &&
            admitted.value.record.ackState !== "acked");
        const acked = await sendAckWithIntent({
          journal,
          workspaceId: config.teamId,
          envelope,
          responder,
          clock,
          needsAckIntent,
          ackDeadline,
          ackSignal: ackController.signal,
          actionSignal: actionController.signal,
          onDiagnostic: options.onDiagnostic,
        });
        clearTimeout(ackTimer);
        if (!acked.ok) return acked;
        if (admitted.value.kind === "payload-mismatch") {
          return await refuseAndReply(
            envelope,
            responder,
            "key-reused",
            "This interaction ID was already admitted with different action arguments.",
            true,
            actionController.signal,
          );
        }
        if (needsAckIntent) {
          await acknowledgeSafely(
            envelope.interactionId,
            "confirm",
            actionController.signal,
          );
        }
        return await runAuthorizedInteraction(
          envelope,
          responder,
          admitted.value,
          actionDeadline,
          actionController.signal,
        );
      } finally {
        clearTimeout(ackTimer);
        actionController.signal.removeEventListener("abort", onActionAbort);
        actionScope.cleanup();
      }
    },

    /**
     * Recover acknowledged pending interactions persisted before a crash.
     * Re-verifies origin, membership, digest, live link and directory grant,
     * executes the action idempotently, and settles the journal entry.
     * Scans by due timestamp with keyset pagination and reschedules transient
     * failures with bounded exponential backoff so later entries make progress.
     */
    async recoverPending(callOptions?: {
      readonly limit?: number;
      readonly signal?: AbortSignal;
    }): Promise<
      Outcome<readonly RecoveredInteractionResult[], "store-unavailable">
    > {
      const parentSignal = callOptions?.signal;
      const listSignal = parentSignal ?? new AbortController().signal;
      const { maxItems, pageSize } = recoveryBounds(callOptions?.limit);
      if (maxItems === 0) return ok([]);
      const dueBeforeMs = clock.wallMs();
      const recoveryResponder: SlackInteractionResponder = { ack: () => true };
      const results: RecoveredInteractionResult[] = [];
      let after: PendingInteractionCursor | undefined;

      while (results.length < maxItems && !parentSignal?.aborted) {
        const requestLimit = Math.min(pageSize, maxItems - results.length);
        const listed = await recoverPendingPage(
          requestLimit,
          dueBeforeMs,
          after,
          listSignal,
        );
        if (!listed.ok) {
          if (results.length === 0) return listed;
          reportDiagnostic(
            options.onDiagnostic,
            "journal",
            listed.failure.code,
          );
          break;
        }
        if (listed.value.length === 0) break;
        await processPendingBatch(
          listed.value,
          recoveryResponder,
          parentSignal,
          listSignal,
          results,
        );
        after = nextRecoveryCursor(listed.value, requestLimit);
        if (after === undefined) break;
      }
      return ok(results);
    },

    /**
     * Delete settled journal rows older than the configured retention window
     * (`CHAT_INTERACTION_RETENTION.defaultSettledRetentionMs` by default) in
     * bounded batches and purge their recovery evidence.
     */
    async pruneExpired(callOptions?: {
      readonly limit?: number;
      readonly signal?: AbortSignal;
    }): Promise<Outcome<number, "store-unavailable">> {
      const parentSignal = callOptions?.signal;
      const signal = parentSignal ?? new AbortController().signal;
      const settledBeforeMs = clock.wallMs() - settledRetentionMs;
      if (settledBeforeMs < 0) return ok(0);
      const batchLimit = Math.max(
        0,
        Math.min(
          callOptions?.limit ?? DEFAULT_RETENTION_BATCH_LIMIT,
          MAX_RECOVERY_PER_PASS,
        ),
      );
      if (batchLimit === 0) return ok(0);
      const maxBatches =
        callOptions?.limit === undefined ? MAX_RETENTION_BATCHES_PER_PASS : 1;
      let total = 0;
      for (let batch = 0; batch < maxBatches; batch += 1) {
        if (parentSignal?.aborted) break;
        const pruned = await journal.pruneSettled(
          { workspaceId: config.teamId, settledBeforeMs, limit: batchLimit },
          signal,
        );
        if (!pruned.ok) {
          reportDiagnostic(
            options.onDiagnostic,
            "retention",
            pruned.failure.code,
          );
          if (total === 0) return pruned;
          break;
        }
        total += pruned.value;
        if (pruned.value < batchLimit) break;
      }
      return ok(total);
    },
  };

  async function recoverOnePending(
    record: AdmittedInteraction,
    responder: SlackInteractionResponder,
    parentSignal: AbortSignal | undefined,
  ): Promise<BridgeActionOutcome> {
    const actionScope = createActionScope(parentSignal);
    const actionController = actionScope.controller;
    const actionDeadline = actionScope.deadline;

    try {
      if (record.input === undefined) {
        const reason =
          "Pending interaction is missing persisted action input for recovery.";
        await settleSafely(
          {
            workspaceId: config.teamId,
            interactionId: record.interactionId,
            status: "refused",
            refusalCode: "internal-defect",
            refusalReason: reason,
          },
          actionController.signal,
        );
        return failed("internal-defect", { reason, acknowledged: true });
      }

      const envelope: SlackInteractionEnvelope = record.input;
      const originCheck = validateEnvelopeOrigin(config, envelope);
      if (!originCheck.ok) {
        return await settleRefusalAndReply(
          envelope,
          responder,
          originCheck.code,
          originCheck.reason,
          actionController.signal,
        );
      }
      const memberCheck = validateActorMembership(config, envelope.actor);
      if (!memberCheck.ok) {
        return await settleRefusalAndReply(
          envelope,
          responder,
          memberCheck.code,
          memberCheck.reason,
          actionController.signal,
        );
      }
      const digest = await sha256(canonicalInteractionPayload(envelope));
      if (digest !== record.payloadDigest) {
        return await settleRefusalAndReply(
          envelope,
          responder,
          "key-reused",
          "Persisted interaction payload does not match its admitted digest.",
          actionController.signal,
        );
      }

      return await runAuthorizedInteraction(
        envelope,
        responder,
        { kind: "existing", record },
        actionDeadline,
        actionController.signal,
      );
    } finally {
      actionScope.cleanup();
    }
  }
}

export type SlackActionBridge = ReturnType<typeof createSlackActionBridge>;
