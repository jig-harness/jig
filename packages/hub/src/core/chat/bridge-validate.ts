// Scope: pure, portable validation and Hub request mapping helpers for
// OP-EXT-02 (`chat.slack.action`). Strictly separate from OP-EXT-01
// notifications.
import { compareStrings } from "../viewer/sorted.ts";
import type {
  LiveViewerGrant,
  ViewerAccess,
  ViewerFailure,
} from "../viewer/ports.ts";
import { rightsRefusal, type WorkRequest } from "../viewer/work-requests.ts";
import {
  BRIDGE_FAILURE_CODES,
  type BridgeFailureCode,
  type ChatActionAttribution,
  type ChatActionReceipt,
  type InteractionSubject,
  type PersistedInteractionInput,
  type SlackActionPayload,
  type SlackActor,
  type SlackBridgeConfig,
  type SlackDecisionAction,
  type SlackInteractionEnvelope,
  type SlackWorkAction,
} from "./bridge-types.ts";
import type { ChatIdentityLink } from "./links.ts";

const TOKEN = /^[A-Za-z0-9._:@/-]{1,128}$/;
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

export type ValidationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code: BridgeFailureCode;
      readonly reason: string;
    };

export function escapeSlackReply(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

// What the viewer commands say too. A host hears of either with its next
// renewal of the lease.
const HELD =
  "An agent that is already running finishes, and nothing is published until the hold is released.";
const STOPPED =
  "An agent that is already running is ended within about a minute.";
const RECORDED_NOTES: Record<SlackWorkAction["kind"], string> = {
  "work.hold": `The hold blocks new work until someone releases it. ${HELD}`,
  "work.stop": `The stop blocks new work until a person releases it. ${STOPPED}`,
  "work.release": "Jig may consider this work again. It may not start at once.",
  "work.retry": "Jig checks this work again. It may not start at once.",
};

/** The private reply to a person whose action the Hub recorded. */
export function recordedReply(
  result: ChatActionReceipt,
  action: SlackActionPayload,
): string {
  const recorded = `Recorded request ${escapeSlackReply(result.receipt.requestId)} for ${escapeSlackReply(action.workId)}.`;
  if (result.kind !== "work-request") return recorded;
  return action.kind === "work.hold" && action.holdUntilAtMs !== undefined
    ? `${recorded} The hold blocks new work until its end time, or until someone releases it. ${HELD}`
    : `${recorded} ${RECORDED_NOTES[result.requestKind]}`;
}

function validToken(value: unknown): value is string {
  return typeof value === "string" && value.isWellFormed() && TOKEN.test(value);
}

const optionalToken = (value: unknown): boolean =>
  value === undefined || validToken(value);

function validRevision(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function nonEmptyWellFormed(value: unknown): value is string {
  return (
    typeof value === "string" && value.trim().length > 0 && value.isWellFormed()
  );
}

function optionalWellFormedString(value: unknown): boolean {
  return (
    value === undefined || (typeof value === "string" && value.isWellFormed())
  );
}

function optionalPositiveSafeInt(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "number" && Number.isSafeInteger(value) && value >= 1)
  );
}

function optionalBoolean(value: unknown): boolean {
  return value === undefined || typeof value === "boolean";
}

export function canonicalInteractionPayload(
  envelope: SlackInteractionEnvelope,
): string {
  const keys = Object.keys(envelope.action).sort(compareStrings);
  return JSON.stringify({
    chatUserId: envelope.actor.chatUserId,
    action: JSON.parse(JSON.stringify(envelope.action, keys)),
  });
}

export function validateEnvelopeOrigin(
  config: SlackBridgeConfig,
  envelope: SlackInteractionEnvelope,
): ValidationResult {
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
  return { ok: true };
}

export function validateActorMembership(
  config: SlackBridgeConfig,
  actor: SlackInteractionEnvelope["actor"],
): ValidationResult {
  if (
    actor.userTeamId !== config.teamId ||
    actor.isGuest === true ||
    actor.isRestricted === true ||
    actor.isUltraRestricted === true ||
    actor.isBot === true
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
  if (!optionalPositiveSafeInt(action.attempt)) {
    return {
      ok: false,
      code: "invalid-request",
      reason: "A stop attempt number must be a positive integer.",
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

function validateHoldAction(
  action: Extract<SlackWorkAction, { kind: "work.hold" }>,
): ValidationResult {
  if (!nonEmptyWellFormed(action.reason)) {
    return {
      ok: false,
      code: "invalid-request",
      reason: "A hold request requires a non-empty reason.",
    };
  }
  if (!optionalPositiveSafeInt(action.holdUntilAtMs)) {
    return {
      ok: false,
      code: "invalid-request",
      reason: "A hold expiry timestamp must be a positive integer.",
    };
  }
  return { ok: true };
}

function validateDecisionAction(action: SlackDecisionAction): ValidationResult {
  if (
    !optionalBoolean(action.attested) ||
    !optionalBoolean(action.guarded) ||
    !optionalBoolean(action.confirmed)
  ) {
    return {
      ok: false,
      code: "invalid-request",
      reason: "Decision guard flags must be booleans.",
    };
  }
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

export function validateActionShape(
  action: SlackActionPayload,
): ValidationResult {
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
  if (action.kind === "work.hold") return validateHoldAction(action);
  if (action.kind === "decision.answer") return validateDecisionAction(action);
  if (action.kind === "work.release" && !optionalToken(action.holdId)) {
    return {
      ok: false,
      code: "invalid-request",
      reason: "A release must name its hold as Jig lists it.",
    };
  }
  if (
    action.kind === "work.retry" &&
    !optionalPositiveSafeInt(action.attempt)
  ) {
    return {
      ok: false,
      code: "invalid-request",
      reason: "A retry attempt number must be a positive integer.",
    };
  }
  if (!optionalWellFormedString(action.reason)) {
    return {
      ok: false,
      code: "invalid-request",
      reason: "An optional action reason must be a valid string.",
    };
  }
  return { ok: true };
}

export function checkGrantPrincipal(
  grant: LiveViewerGrant,
  nowMs: number,
): ValidationResult {
  if (grant.expiresAtMs <= nowMs) {
    return {
      ok: false,
      code: "grant-stale",
      reason: "Your Jig access grant has expired.",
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
  return { ok: true };
}

export function checkRepoScope(
  grant: LiveViewerGrant,
  repoId: string,
): ValidationResult {
  if (!grant.repositories.includes(repoId)) {
    return {
      ok: false,
      code: "outside-scope",
      reason: `You do not have write scope for repository ${escapeSlackReply(repoId)}.`,
    };
  }
  return { ok: true };
}

export function toViewerAccess(
  instanceId: string,
  grant: LiveViewerGrant,
  scopedRepoId: string,
): ViewerAccess {
  return {
    instanceId,
    principalId: grant.principalId,
    principalKind: grant.principalKind,
    audience: "cli",
    grantRevision: grant.grantRevision,
    grantExpiresAtMs: grant.expiresAtMs,
    scopeDigest: grant.scopeDigest,
    repositories: [scopedRepoId],
    capabilities: grant.capabilities,
    fleetScope: grant.fleetScope,
    teamIds: [],
    visibleHostIds: [],
    // The lists above join what each group gives, also in other repositories.
    ...(grant.parts && {
      parts: grant.parts
        .filter(({ repositories }) => repositories.includes(scopedRepoId))
        .map(({ expiresAtMs: _end, ...part }) => ({
          ...part,
          repositories: [scopedRepoId],
        })),
    }),
  };
}

/** Why the repeat of a settled interaction is refused, now or as it was then.
 * The earlier answer tells of the work, so a request on work takes today's
 * rights in its repository again. */
export function settledRefusal(
  instanceId: string,
  { link, grant }: { link: ChatIdentityLink; grant: LiveViewerGrant },
  { action }: Pick<SlackInteractionEnvelope, "action">,
  record: {
    readonly status: "pending" | "done" | "refused";
    readonly receipt?: ChatActionReceipt;
    readonly refusalCode?: BridgeFailureCode;
    readonly refusalReason?: string;
  },
): { code: BridgeFailureCode; reason: string } | undefined {
  if (record.status === "pending") return undefined;
  if (action.kind !== "decision.answer") {
    const access = toViewerAccess(instanceId, grant, action.repoId);
    const refused = rightsRefusal(access, action.kind, action.repoId);
    if (refused !== undefined)
      return { code: mapViewerFailure(refused.code), reason: refused.reason };
  }
  if (record.status === "refused")
    return {
      code: record.refusalCode ?? "invalid-request",
      reason: record.refusalReason ?? "This interaction was already refused.",
    };
  if (
    record.receipt !== undefined &&
    record.receipt.attribution.principalId !== link.principalId
  )
    return {
      code: "key-reused",
      reason:
        "This interaction ID already belongs to a different linked principal.",
    };
  return undefined;
}

const given = <K extends string, V>(
  key: K,
  value: V | undefined,
): Partial<Record<K, V>> =>
  value === undefined ? {} : ({ [key]: value } as Record<K, V>);

export function toWorkRequest(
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
          ...given("attempt", action.attempt),
          ...given("reason", action.reason),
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
          ...given("holdUntilAtMs", action.holdUntilAtMs),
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
          ...given("holdId", action.holdId),
          ...given("reason", action.reason),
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
            ...given("attempt", action.attempt),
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
          ...given("attempt", action.attempt),
          idempotencyKey,
          reason: action.reason,
        },
      };
  }
}

/** How the slash command names what the refused request left open. */
const NAMING: Partial<
  Record<SlackActionPayload["kind"], (action: string) => string>
> = {
  "work.release": (target) => `/jig release ${target} <name>`,
  "work.retry": (target) => `/jig retry ${target} attempt:<number>`,
  "work.stop": (target) => `/jig stop ${target} attempt:<number> <reason>`,
};

/** A refusal that lists what the request could have named, and how. */
export function refusedReply(
  { reason, choices = [] }: Pick<ViewerFailure, "reason" | "choices">,
  action: SlackActionPayload,
): string {
  const naming = NAMING[action.kind];
  if (!choices.length || !naming) return reason;
  const revision =
    "expectedEvidenceRevision" in action
      ? ` ${action.expectedEvidenceRevision}`
      : "";
  const target = `${action.repoId} ${action.workId}${revision}`;
  return [
    reason,
    ...choices.map((choice) => `• ${choice}`),
    `In chat: ${naming(target)}`,
  ].join("\n");
}

export function mapViewerFailure(code: string): BridgeFailureCode {
  return MAPPED_VIEWER_CODES.has(code as BridgeFailureCode)
    ? (code as BridgeFailureCode)
    : "internal-defect";
}

export function buildAttribution(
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

const VALID_FAILURE_CODES: ReadonlySet<string> = new Set(BRIDGE_FAILURE_CODES);
const VALID_WORK_KINDS: ReadonlySet<string> = new Set([
  "work.retry",
  "work.hold",
  "work.release",
  "work.stop",
]);
const VALID_ACTION_KINDS: ReadonlySet<string> = new Set([
  "work.retry",
  "work.hold",
  "work.release",
  "work.stop",
  "decision.answer",
]);

function objectFields(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

/** Strip ephemeral secret `responseUrl` before persisting an admitted interaction for recovery. */
export function toPersistedInteractionInput(
  envelope: SlackInteractionEnvelope,
): PersistedInteractionInput {
  const actor: SlackActor = {
    chatUserId: envelope.actor.chatUserId,
    userTeamId: envelope.actor.userTeamId,
    ...given("isGuest", envelope.actor.isGuest),
    ...given("isRestricted", envelope.actor.isRestricted),
    ...given("isUltraRestricted", envelope.actor.isUltraRestricted),
    ...given("isBot", envelope.actor.isBot),
  };
  return {
    envelopeId: envelope.envelopeId,
    interactionId: envelope.interactionId,
    appId: envelope.appId,
    teamId: envelope.teamId,
    enterpriseId: envelope.enterpriseId,
    ...given("channelId", envelope.channelId),
    actor,
    action: envelope.action,
  };
}

function validStoredActor(value: unknown): value is SlackActor {
  const fields = objectFields(value);
  if (fields === null) return false;
  return (
    validToken(fields.chatUserId) &&
    validToken(fields.userTeamId) &&
    optionalBoolean(fields.isGuest) &&
    optionalBoolean(fields.isRestricted) &&
    optionalBoolean(fields.isUltraRestricted) &&
    optionalBoolean(fields.isBot)
  );
}

function validStoredAction(value: unknown): value is SlackActionPayload {
  const fields = objectFields(value);
  if (fields === null || typeof fields.kind !== "string") return false;
  if (!VALID_ACTION_KINDS.has(fields.kind)) return false;
  return validateActionShape(fields as unknown as SlackActionPayload).ok;
}

/** Validate persisted interaction input read from or written to the pre-ack journal. */
export function validatePersistedInteractionInput(
  value: unknown,
  workspaceId: string,
  interactionId: string,
): PersistedInteractionInput | undefined {
  const fields = objectFields(value);
  if (fields === null) return undefined;
  if ("responseUrl" in fields && fields.responseUrl !== undefined) {
    return undefined;
  }
  if (
    !validToken(fields.envelopeId) ||
    fields.interactionId !== interactionId ||
    !validToken(fields.interactionId) ||
    !validToken(fields.appId) ||
    fields.teamId !== workspaceId ||
    !validToken(fields.teamId) ||
    (fields.enterpriseId !== null && !validToken(fields.enterpriseId)) ||
    !optionalToken(fields.channelId) ||
    !validStoredActor(fields.actor) ||
    !validStoredAction(fields.action)
  ) {
    return undefined;
  }
  return {
    envelopeId: fields.envelopeId,
    interactionId: fields.interactionId,
    appId: fields.appId,
    teamId: fields.teamId,
    enterpriseId: fields.enterpriseId,
    ...given("channelId", fields.channelId as string | undefined),
    actor: fields.actor,
    action: fields.action,
  };
}

function validStoredAttribution(
  value: unknown,
  workspaceId: string,
  interactionId: string,
): value is ChatActionAttribution {
  const fields = objectFields(value);
  if (fields === null) return false;
  return (
    fields.via === "chat" &&
    nonEmptyWellFormed(fields.bridgeIdentity) &&
    fields.workspaceId === workspaceId &&
    (fields.enterpriseId === null || nonEmptyWellFormed(fields.enterpriseId)) &&
    nonEmptyWellFormed(fields.chatUserId) &&
    nonEmptyWellFormed(fields.forgeLogin) &&
    nonEmptyWellFormed(fields.principalId) &&
    fields.interactionId === interactionId
  );
}

function validWorkReceipt(value: unknown): boolean {
  const fields = objectFields(value);
  if (fields === null) return false;
  return (
    nonEmptyWellFormed(fields.requestId) &&
    isPositiveSafeInt(fields.requestRevision) &&
    fields.state === "recorded" &&
    isNonNegativeSafeInt(fields.recordedAtMs)
  );
}

function validDecisionReceipt(value: unknown): boolean {
  const fields = objectFields(value);
  if (fields === null) return false;
  return (
    nonEmptyWellFormed(fields.requestId) &&
    nonEmptyWellFormed(fields.workId) &&
    nonEmptyWellFormed(fields.decisionKey) &&
    nonEmptyWellFormed(fields.option) &&
    isNonNegativeSafeInt(fields.recordedAtMs)
  );
}

export type ValidatedSettledJournal =
  | {
      readonly status: "done";
      readonly receipt: ChatActionReceipt;
    }
  | {
      readonly status: "refused";
      readonly refusalCode: BridgeFailureCode;
      readonly refusalReason: string;
    };

function validateRefusedReceipt(
  fields: Record<string, unknown>,
): ValidatedSettledJournal | undefined {
  if (
    fields.receipt !== undefined ||
    typeof fields.refusalCode !== "string" ||
    !VALID_FAILURE_CODES.has(fields.refusalCode) ||
    !nonEmptyWellFormed(fields.refusalReason)
  ) {
    return undefined;
  }
  return {
    status: "refused",
    refusalCode: fields.refusalCode as BridgeFailureCode,
    refusalReason: fields.refusalReason,
  };
}

function validateDoneReceipt(
  fields: Record<string, unknown>,
  workspaceId: string,
  interactionId: string,
): ValidatedSettledJournal | undefined {
  if (fields.refusalCode !== undefined || fields.refusalReason !== undefined) {
    return undefined;
  }
  const receipt = objectFields(fields.receipt);
  if (
    receipt === null ||
    !nonEmptyWellFormed(receipt.idempotencyKey) ||
    !validStoredAttribution(receipt.attribution, workspaceId, interactionId)
  ) {
    return undefined;
  }
  if (receipt.kind === "work-request") {
    return typeof receipt.requestKind === "string" &&
      VALID_WORK_KINDS.has(receipt.requestKind) &&
      validWorkReceipt(receipt.receipt)
      ? { status: "done", receipt: receipt as unknown as ChatActionReceipt }
      : undefined;
  }
  if (receipt.kind === "decision-answer") {
    return receipt.requestKind === undefined &&
      validDecisionReceipt(receipt.receipt)
      ? { status: "done", receipt: receipt as unknown as ChatActionReceipt }
      : undefined;
  }
  return undefined;
}

/** Full status-specific validation for settled interaction journal rows. */
export function validateSettledJournalReceipt(
  value: unknown,
  workspaceId: string,
  interactionId: string,
): ValidatedSettledJournal | undefined {
  const fields = objectFields(value);
  if (fields === null) return undefined;
  if (fields.status === "refused") return validateRefusedReceipt(fields);
  if (fields.status === "done") {
    return validateDoneReceipt(fields, workspaceId, interactionId);
  }
  return undefined;
}

/** Validate a minimal erasable subject association (`chatUserId` and/or `principalId`). */
export function validateInteractionSubject(
  value: unknown,
): InteractionSubject | undefined {
  const fields = objectFields(value);
  if (fields === null) return undefined;
  const chatUserId =
    fields.chatUserId === undefined ? undefined : fields.chatUserId;
  const principalId =
    fields.principalId === undefined ? undefined : fields.principalId;
  if (chatUserId !== undefined && !nonEmptyWellFormed(chatUserId)) {
    return undefined;
  }
  if (principalId !== undefined && !nonEmptyWellFormed(principalId)) {
    return undefined;
  }
  return {
    ...given("chatUserId", chatUserId as string | undefined),
    ...given("principalId", principalId as string | undefined),
  };
}

/** Merge two validated subject associations, preferring defined fields from `next`. */
export function mergeInteractionSubjects(
  ...subjects: readonly (InteractionSubject | undefined)[]
): InteractionSubject | undefined {
  let chatUserId: string | undefined;
  let principalId: string | undefined;
  for (const subject of subjects) {
    if (subject === undefined) continue;
    if (subject.chatUserId !== undefined) chatUserId = subject.chatUserId;
    if (subject.principalId !== undefined) principalId = subject.principalId;
  }
  if (chatUserId === undefined && principalId === undefined) return undefined;
  return {
    ...given("chatUserId", chatUserId),
    ...given("principalId", principalId),
  };
}

/** Validate a `ChatInteractionJournal.settle` call's status-specific fields. */
export function validateSettleInput(input: {
  readonly workspaceId: string;
  readonly interactionId: string;
  readonly status: "done" | "refused";
  readonly receipt?: ChatActionReceipt;
  readonly refusalCode?: BridgeFailureCode;
  readonly refusalReason?: string;
}): ValidatedSettledJournal | undefined {
  return validateSettledJournalReceipt(
    {
      status: input.status,
      ...given("receipt", input.receipt),
      ...given("refusalCode", input.refusalCode),
      ...given("refusalReason", input.refusalReason),
    },
    input.workspaceId,
    input.interactionId,
  );
}
