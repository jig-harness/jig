// Scope: OP-EXT-02 (`chat.slack.action`) Slack Socket Mode action bridge
// (ADR-0022). Verifies workspace, enterprise, app, membership, linked forge
// identity (`chat-link`) and live actor rights (`ChatActorDirectory`), admits
// each interaction durably before acknowledging within Slack's 3s budget, and
// turns each verified interaction—including redeliveries—into exactly one
// checked Hub request receipt.
import { type HubClock, startDeadline } from "../clock.ts";
import { failed, ok } from "../outcome.ts";
import { compareStrings, sha256 } from "../viewer/authority.ts";
import type { LiveViewerGrant, ViewerAccess } from "../viewer/ports.ts";
import type { WorkRequest, WorkRequests } from "../viewer/work-requests.ts";
import type {
  BridgeActionOutcome,
  BridgeDecisionPort,
  BridgeFailureCode,
  ChatActionAttribution,
  ChatActionReceipt,
  ChatActorDirectory,
  ChatInteractionJournal,
  SlackActionPayload,
  SlackBridgeConfig,
  SlackDecisionAction,
  SlackInteractionEnvelope,
  SlackInteractionResponder,
  SlackWorkAction,
} from "./bridge-types.ts";
import type { ChatIdentityLink, ChatLinkStore } from "./links.ts";

const DEFAULT_ACK_DEADLINE_MS = 3_000;
const DEFAULT_ACTION_DEADLINE_MS = 5_000;
const TOKEN = /^[A-Za-z0-9._:@/-]{1,128}$/;

export interface SlackActionBridgeOptions {
  readonly config: SlackBridgeConfig;
  readonly clock: HubClock;
  readonly linkStore: ChatLinkStore;
  readonly directory: ChatActorDirectory;
  readonly workRequests: WorkRequests;
  readonly journal: ChatInteractionJournal;
  readonly decisions?: BridgeDecisionPort;
}

function validToken(value: unknown): value is string {
  return typeof value === "string" && value.isWellFormed() && TOKEN.test(value);
}

function validRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** Canonical interaction idempotency key per `ordering-and-recovery.md` (workspace + interaction ID). */
export function interactionIdempotencyKey(
  workspaceId: string,
  interactionId: string,
): string {
  return `slack:${workspaceId}:${interactionId}`;
}

function canonicalInteractionPayload(
  envelope: SlackInteractionEnvelope,
): string {
  const keys = Object.keys(envelope.action).sort(compareStrings);
  return JSON.stringify({
    chatUserId: envelope.actor.chatUserId,
    action: JSON.parse(JSON.stringify(envelope.action, keys)),
  });
}

function validateEnvelopeAndMembership(
  config: SlackBridgeConfig,
  envelope: SlackInteractionEnvelope,
): { ok: true } | { ok: false; code: BridgeFailureCode; reason: string } {
  if (
    !validToken(envelope.envelopeId) ||
    !validToken(envelope.interactionId) ||
    !validToken(envelope.actor.chatUserId)
  ) {
    return {
      ok: false,
      code: "invalid-request",
      reason: "The Slack interaction is missing required identifiers.",
    };
  }
  if (envelope.appId !== config.appId) {
    return {
      ok: false,
      code: "unauthorized",
      reason: "The Slack interaction does not belong to the configured app.",
    };
  }
  if (envelope.teamId !== config.teamId) {
    return {
      ok: false,
      code: "unauthorized",
      reason:
        "The Slack interaction does not belong to the configured workspace.",
    };
  }
  if (envelope.enterpriseId !== config.enterpriseId) {
    return {
      ok: false,
      code: "unauthorized",
      reason:
        "The Slack interaction does not match the configured enterprise workspace.",
    };
  }
  if (
    envelope.actor.userTeamId !== config.teamId ||
    envelope.actor.isGuest === true ||
    envelope.actor.isRestricted === true ||
    envelope.actor.isUltraRestricted === true ||
    envelope.actor.isBot === true
  ) {
    return {
      ok: false,
      code: "unauthorized",
      reason:
        "Only full members of the configured Slack workspace may run actions.",
    };
  }
  return { ok: true };
}

type ValidationResult =
  | { ok: true }
  | { ok: false; code: BridgeFailureCode; reason: string };

const VALID_STOP_SCOPES = new Set(["attempt", "drive", "stage"]);
const VALID_STOP_STAGES = new Set(["pickup", "drive", "followup", "steward"]);
const MAPPED_VIEWER_CODES = new Set<BridgeFailureCode>([
  "unauthorized",
  "outside-scope",
  "stale-revision",
  "key-reused",
  "work-stopped",
  "budget-exhausted",
  "grant-stale",
  "invalid-request",
  "deadline-passed",
  "recovery-paused",
  "not-found",
  "hub-busy",
]);

function nonEmptyWellFormed(value: unknown): value is string {
  return (
    typeof value === "string" && value.trim().length > 0 && value.isWellFormed()
  );
}

function validateStopAction(
  action: Extract<SlackWorkAction, { kind: "work.stop" }>,
): ValidationResult {
  if (!VALID_STOP_SCOPES.has(action.scope)) {
    return {
      ok: false,
      code: "outside-scope",
      reason:
        "Only attempt, drive, and stage stops can be requested from Slack.",
    };
  }
  if (action.scope === "stage" && !VALID_STOP_STAGES.has(action.stage ?? "")) {
    return {
      ok: false,
      code: "invalid-request",
      reason: "A stage stop must name a valid stage.",
    };
  }
  if (!nonEmptyWellFormed(action.reason)) {
    return {
      ok: false,
      code: "invalid-request",
      reason: "A stop request requires a non-empty reason.",
    };
  }
  return { ok: true };
}

function validateDecisionAction(action: SlackDecisionAction): ValidationResult {
  if (action.attested === true) {
    return {
      ok: false,
      code: "outside-scope",
      reason: "Attested decision classes cannot be answered from Slack.",
    };
  }
  if (action.guarded === true && action.confirmed !== true) {
    return {
      ok: false,
      code: "confirmation-required",
      reason:
        "This decision option is guarded and requires explicit confirmation.",
    };
  }
  if (
    !validToken(action.decisionKey) ||
    !validToken(action.digest) ||
    !validToken(action.occurrence) ||
    !nonEmptyWellFormed(action.option)
  ) {
    return {
      ok: false,
      code: "invalid-request",
      reason:
        "The decision answer is missing key, digest, occurrence, or option.",
    };
  }
  return { ok: true };
}

function validateActionShape(action: SlackActionPayload): ValidationResult {
  if (
    !validToken(action.repoId) ||
    !validToken(action.workId) ||
    (action.kind !== "work.stop" &&
      !validRevision(action.expectedEvidenceRevision))
  ) {
    return {
      ok: false,
      code: "invalid-request",
      reason:
        "The Slack action is missing a valid repository, work ID, or revision.",
    };
  }
  if (action.kind === "work.stop") return validateStopAction(action);
  if (action.kind === "work.hold" && !nonEmptyWellFormed(action.reason)) {
    return {
      ok: false,
      code: "invalid-request",
      reason: "A hold request requires a non-empty reason.",
    };
  }
  if (action.kind === "decision.answer") return validateDecisionAction(action);
  return { ok: true };
}

function checkGrantScope(
  grant: LiveViewerGrant,
  repoId: string,
  nowMs: number,
): { ok: true } | { ok: false; code: BridgeFailureCode; reason: string } {
  if (grant.expiresAtMs <= nowMs) {
    return {
      ok: false,
      code: "grant-stale",
      reason: "Your Hub access grant has expired.",
    };
  }
  if (grant.principalKind !== "human") {
    return {
      ok: false,
      code: "outside-scope",
      reason: "Only human principals may submit actions from Slack.",
    };
  }
  if (!grant.capabilities.includes("work.operate")) {
    return {
      ok: false,
      code: "outside-scope",
      reason: "Your grant does not include the work.operate capability.",
    };
  }
  if (!grant.repositories.includes(repoId)) {
    return {
      ok: false,
      code: "outside-scope",
      reason: `You do not have write scope for repository ${repoId}.`,
    };
  }
  return { ok: true };
}

function toViewerAccess(
  instanceId: string,
  grant: LiveViewerGrant,
): ViewerAccess {
  return {
    instanceId,
    principalId: grant.principalId,
    principalKind: grant.principalKind,
    audience: "cli",
    grantRevision: grant.grantRevision,
    grantExpiresAtMs: grant.expiresAtMs,
    scopeDigest: grant.scopeDigest,
    repositories: grant.repositories,
    capabilities: grant.capabilities,
    fleetScope: grant.fleetScope,
    teamIds: [],
    visibleHostIds: [],
  };
}

function toWorkRequest(
  action: SlackWorkAction,
  idempotencyKey: string,
): WorkRequest {
  const id = `slack-${crypto.randomUUID()}`;
  switch (action.kind) {
    case "work.retry":
      return {
        kind: "work.retry",
        v: 1,
        id,
        payload: {
          workId: action.workId,
          expectedEvidenceRevision: action.expectedEvidenceRevision,
          idempotencyKey,
          ...(action.reason === undefined ? {} : { reason: action.reason }),
        },
      };
    case "work.hold":
      return {
        kind: "work.hold",
        v: 1,
        id,
        payload: {
          workId: action.workId,
          expectedEvidenceRevision: action.expectedEvidenceRevision,
          idempotencyKey,
          reason: action.reason,
          ...(action.holdUntilAtMs === undefined
            ? {}
            : { holdUntilAtMs: action.holdUntilAtMs }),
        },
      };
    case "work.release":
      return {
        kind: "work.release",
        v: 1,
        id,
        payload: {
          workId: action.workId,
          expectedEvidenceRevision: action.expectedEvidenceRevision,
          idempotencyKey,
          ...(action.reason === undefined ? {} : { reason: action.reason }),
        },
      };
    case "work.stop":
      if (action.scope === "stage") {
        return {
          kind: "work.stop",
          v: 1,
          id,
          payload: {
            scope: "stage",
            stage: action.stage ?? "drive",
            workId: action.workId,
            ...(action.attempt === undefined
              ? {}
              : { attempt: action.attempt }),
            idempotencyKey,
            reason: action.reason,
          },
        };
      }
      return {
        kind: "work.stop",
        v: 1,
        id,
        payload: {
          scope: action.scope,
          workId: action.workId,
          ...(action.attempt === undefined ? {} : { attempt: action.attempt }),
          idempotencyKey,
          reason: action.reason,
        },
      };
  }
}

function mapViewerFailure(code: string): BridgeFailureCode {
  return MAPPED_VIEWER_CODES.has(code as BridgeFailureCode)
    ? (code as BridgeFailureCode)
    : "internal-defect";
}

function buildAttribution(
  config: SlackBridgeConfig,
  envelope: SlackInteractionEnvelope,
  link: ChatIdentityLink,
): ChatActionAttribution {
  return {
    via: "chat",
    bridgeIdentity: config.bridgeIdentity,
    workspaceId: config.teamId,
    enterpriseId: config.enterpriseId,
    chatUserId: link.chatUserId,
    forgeLogin: link.forgeLogin,
    principalId: link.principalId,
    interactionId: envelope.interactionId,
  };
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
): Promise<void> {
  if (responder.replyPrivate === undefined) return;
  try {
    await responder.replyPrivate({ envelope, ...reply }, signal);
  } catch {
    // Ephemeral reply delivery failure never alters the authoritative Hub receipt.
  }
}

export function createSlackActionBridge(options: SlackActionBridgeOptions) {
  const { config, clock, linkStore, directory, workRequests, journal } =
    options;
  const ackDeadlineMs = config.ackDeadlineMs ?? DEFAULT_ACK_DEADLINE_MS;
  const actionDeadlineMs =
    config.actionDeadlineMs ?? DEFAULT_ACTION_DEADLINE_MS;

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
      { ok: false, code, text: `Refused (${code}): ${reason}` },
      signal,
    );
    return failed(code, { reason, acknowledged });
  }

  async function resolveAuthorizedActor(
    envelope: SlackInteractionEnvelope,
    signal: AbortSignal,
  ): Promise<
    | { ok: true; link: ChatIdentityLink; grant: LiveViewerGrant }
    | { ok: false; code: BridgeFailureCode; reason: string }
  > {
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
        code: "store-unavailable",
        reason: "Could not read chat identity links.",
      };
    }
    const link = linkFound.value;
    if (link === undefined || link.revokedAtMs !== null) {
      return {
        ok: false,
        code: "unauthorized",
        reason:
          "Your Slack user is not linked to an active forge login on this Hub.",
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
      };
    }

    const scopeCheck = checkGrantScope(
      liveGrant.value,
      envelope.action.repoId,
      clock.wallMs(),
    );
    if (!scopeCheck.ok) return scopeCheck;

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
          reason: "Decision answers are not enabled on this Hub bridge.",
        };
      }
      const answered = await options.decisions.submitAnswer(
        {
          idempotencyKey,
          action: envelope.action as SlackDecisionAction,
          attribution,
          grant,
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
    const access = toViewerAccess(config.instanceId, grant);
    const recorded = await workRequests.record(access, workRequest, signal);
    if (!recorded.ok) {
      return {
        ok: false,
        code: mapViewerFailure(recorded.code),
        reason: recorded.reason,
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
        text: `Recorded request ${result.receipt.requestId} for ${envelope.action.workId}.`,
      },
      signal,
    );
    return ok({ acknowledged: true, result });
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
          };
        },
    actionDeadline: ReturnType<typeof startDeadline>,
    signal: AbortSignal,
  ): Promise<BridgeActionOutcome> {
    const authorized = await resolveAuthorizedActor(envelope, signal);
    if (!authorized.ok) {
      return refuseAndReply(
        envelope,
        responder,
        authorized.code,
        authorized.reason,
        true,
        signal,
      );
    }
    const shapeCheck = validateActionShape(envelope.action);
    if (!shapeCheck.ok) {
      return refuseAndReply(
        envelope,
        responder,
        shapeCheck.code,
        shapeCheck.reason,
        true,
        signal,
      );
    }
    if (
      admitted.kind === "existing" &&
      admitted.record.status === "done" &&
      admitted.record.receipt !== undefined
    ) {
      if (
        admitted.record.receipt.attribution.principalId !==
        authorized.link.principalId
      ) {
        return refuseAndReply(
          envelope,
          responder,
          "key-reused",
          "This interaction ID already belongs to a different linked principal.",
          true,
          signal,
        );
      }
      return replyRecorded(
        envelope,
        responder,
        admitted.record.receipt,
        signal,
      );
    }
    if (actionDeadline.expired() || actionDeadline.aborted()) {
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
      await journal.settle(
        {
          workspaceId: config.teamId,
          interactionId: envelope.interactionId,
          status: "refused",
          refusalCode: executed.code,
        },
        signal,
      );
      return refuseAndReply(
        envelope,
        responder,
        executed.code,
        executed.reason,
        true,
        signal,
      );
    }
    await journal.settle(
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

  return {
    async handleInteraction(
      envelope: SlackInteractionEnvelope,
      responder: SlackInteractionResponder,
      callOptions?: { readonly signal?: AbortSignal },
    ): Promise<BridgeActionOutcome> {
      const actionController = new AbortController();
      const parentSignal = callOptions?.signal;
      const onParentAbort = () => actionController.abort();
      if (parentSignal?.aborted) actionController.abort();
      else
        parentSignal?.addEventListener("abort", onParentAbort, { once: true });

      const ackDeadline = startDeadline(clock, {
        allowancesMs: [ackDeadlineMs],
        signal: actionController.signal,
      });
      const actionDeadline = startDeadline(clock, {
        allowancesMs: [actionDeadlineMs],
        signal: actionController.signal,
      });

      try {
        const envelopeCheck = validateEnvelopeAndMembership(config, envelope);
        if (!envelopeCheck.ok) {
          return await refuseAndReply(
            envelope,
            responder,
            envelopeCheck.code,
            envelopeCheck.reason,
            false,
            actionController.signal,
          );
        }

        const payloadDigest = await sha256(
          canonicalInteractionPayload(envelope),
        );
        const admitted = await journal.admit(
          {
            workspaceId: config.teamId,
            interactionId: envelope.interactionId,
            payloadDigest,
            nowMs: clock.wallMs(),
          },
          actionController.signal,
        );
        if (!admitted.ok) {
          return failed("store-unavailable", {
            reason: "Failed to durably admit the Slack interaction.",
            acknowledged: false,
          });
        }
        if (ackDeadline.expired() || ackDeadline.aborted()) {
          return failed("deadline-passed", {
            reason: "Slack acknowledgement deadline expired before ack.",
            acknowledged: false,
          });
        }

        await responder.ack(envelope.envelopeId, actionController.signal);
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
        return await runAuthorizedInteraction(
          envelope,
          responder,
          admitted.value,
          actionDeadline,
          actionController.signal,
        );
      } finally {
        parentSignal?.removeEventListener("abort", onParentAbort);
      }
    },
  };
}

export type SlackActionBridge = ReturnType<typeof createSlackActionBridge>;
