/** Backward-compatible validation of optional launch-record fields. */
import { isMapping } from "../../shared/config-layers.ts";
import { TIERS } from "./account-tiers.ts";
import { isStandingAnswer } from "./routine-questions.ts";
import { isCarriedAnswer } from "./station-answer-store.ts";
import { HARNESS_VENDOR, type Harness } from "./provider-environment.ts";
import { parseMs } from "../../shared/time.ts";
import { currentTickStarter } from "./tick-starter.ts";
import { swallow } from "../../shared/errors.ts";

/** A record field only when a read supplied a valid change time. */
export function changedAtField(at: string | null | undefined): {
  changedAt?: string;
} {
  return typeof at === "string" && Number.isFinite(parseMs(at))
    ? { changedAt: at }
    : {};
}

/** Preserve the starter originally stamped on a launch record. */
export function stampStarter(
  tick: { startedBy?: string },
  stored: { record: string } | null,
): void {
  if (stored === null) {
    const startedBy = currentTickStarter();
    if (tick.startedBy === undefined && startedBy !== undefined)
      tick.startedBy = startedBy;
    return;
  }
  try {
    const found: unknown = JSON.parse(stored.record);
    if (isMapping(found) && typeof found.startedBy === "string")
      tick.startedBy = found.startedBy;
  } catch (error) {
    swallow(error, "a stored launch record does not read; it names no starter");
  }
}

function optionalText(value: unknown): boolean {
  return value === undefined || value === null || typeof value === "string";
}

/** Whether a value is absent or a time. */
function optionalTime(value: unknown): boolean {
  return (
    value === undefined ||
    (typeof value === "string" && Number.isFinite(parseMs(value)))
  );
}

/** Whether a value is absent, `null`, or a whole number of seconds. */
function optionalSeconds(value: unknown): boolean {
  if (value === undefined || value === null) return true;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Whether a value is absent or a positive whole number. */
function optionalPositiveInteger(value: unknown): boolean {
  if (value === undefined) return true;
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Whether a value is absent or an array whose members are strings. */
function optionalStrings(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) && value.every((v) => typeof v === "string"))
  );
}

/** A record's optional `batchItems` and `tier`. */
function batchAndTierShapes(value: Record<string, unknown>): boolean {
  return (
    batchShape(value.batchItems) &&
    (value.tier === undefined ||
      (TIERS as readonly unknown[]).includes(value.tier))
  );
}

/** Optional telemetry fields kept on a launch record for its pass-usage row (`pass-usage.ts`). */
export interface LaunchTelemetryFields {
  /** A pickup's routed implementer agent (`route.ts`), when derived; absent otherwise. */
  routeAgent?: string | null;
  /** The skill variant identifier the launch ran under; absent when none was set. */
  skillVariant?: string | null;
}

/** What a record keeps of a pickup's relaunch and optional telemetry. */
export interface RelaunchFields extends LaunchTelemetryFields {
  /** The source pickup and the head of its original tree (`pickup-relaunch.ts`). */
  relaunchOf?: string;
  relaunchHead?: string;
  /** For the relaunch of a pickup stopped on a fault of its host: that fault, which the relaunch's prompt names (`pickup-host-fault.ts`). */
  relaunchFault?: string;
  relaunchDependency?: string;
  /** For the relaunch of a claimed pickup whose push the host's test lock held past its wait (`pickup-lock-wait.ts`): its prompt is to push and go on. */
  relaunchLockWait?: true;
  relaunchFailedPickup?: true;
}

/** The fields a later version added, each absent or of its type. */
export function optionalLaunchFields(value: Record<string, unknown>): boolean {
  return (
    optionalProvider(value) &&
    [
      "agentId",
      "routeAgent",
      "skillVariant",
      "model",
      "effort",
      "command",
      "sessionId",
      "mark",
      "rearmLabel",
      "replacementActor",
      "noReplay",
      "servedPerson",
      "ancestorEpic",
      "factoryAncestor",
      "blockingFor",
      "stewardResume",
      "stewardContext",
      "stewardRequest",
      "relaunchOf",
      "relaunchHead",
      "relaunchFault",
      "relaunchDependency",
      "heads",
      "startedBy",
    ].every((k) => optionalText(value[k])) &&
    optionalEpicAccept(value.epicAccept) &&
    [value.marker, value.round].every(
      (v) => v === undefined || v === null || typeof v === "number",
    ) &&
    batchAndTierShapes(value) &&
    [undefined, "hold", "start"].includes(value.missingPriority as string) &&
    (value.stewardDecision === undefined ||
      Number.isSafeInteger(value.stewardDecision)) &&
    [
      value.ancestors,
      value.claimedItems,
      value.releasedItems,
      value.continuedItems,
      value.codexPassArgs,
      value.routineClasses,
      value.credentialEnv,
    ].every(optionalStrings) &&
    optionalHostDriverReplacement(value.replacesHostDriver) &&
    [value.passTimeoutSec, value.rerunDied].every(optionalSeconds) &&
    [
      value.followupWithinMs,
      value.accountLaunchOrdinal,
      value.rearmRequestId,
      value.startupFailureThreshold,
    ].every(optionalPositiveInteger) &&
    booleanFlagsShape(value) &&
    answerShapes(value) &&
    [
      value.endedAt,
      value.cancelledAt,
      value.openedAt,
      value.runEndedAt,
      value.changedAt,
    ].every(optionalTime) &&
    optionalTestLockWait(value.testLockWait) &&
    isRedrive(value.redrive)
  );
}

/** A record's optional standing and carried answers. */
function answerShapes(value: Record<string, unknown>): boolean {
  return (
    (value.standing === undefined ||
      value.standing === null ||
      isStandingAnswer(value.standing)) &&
    (value.answered === undefined || isCarriedAnswer(value.answered))
  );
}

/** A record's optional acceptance claim: its comment, its lease and the branch its settlement reads configuration from. */
function optionalEpicAccept(value: unknown): boolean {
  return (
    value === undefined ||
    (isMapping(value) &&
      typeof value.comment === "string" &&
      value.comment !== "" &&
      typeof value.leaseExpiresAt === "string" &&
      Number.isFinite(parseMs(value.leaseExpiresAt)) &&
      typeof value.defaultBranch === "string" &&
      value.defaultBranch !== "")
  );
}

/** Whether a value is absent or identifies the host driver a takeover replaces. */
function optionalHostDriverReplacement(value: unknown): boolean {
  return (
    value === undefined ||
    (isMapping(value) &&
      typeof value.clone === "string" &&
      Number.isSafeInteger(value.pr) &&
      (value.pr as number) > 0 &&
      typeof value.since === "string")
  );
}

/** Whether a value is absent or a stored test-lock observation. */
function optionalTestLockWait(value: unknown): boolean {
  return (
    value === undefined ||
    (isMapping(value) &&
      Number.isSafeInteger(value.pid) &&
      (value.pid as number) > 0 &&
      typeof value.workspace === "string" &&
      typeof value.since === "string" &&
      Number.isFinite(parseMs(value.since)) &&
      typeof value.observedAt === "string" &&
      Number.isFinite(parseMs(value.observedAt)) &&
      typeof value.waiting === "boolean")
  );
}

/** Whether a value is absent, `null`, or a stale cause. */
function isRedrive(value: unknown): boolean {
  return (
    value === undefined ||
    value === null ||
    (isMapping(value) &&
      typeof value.cause === "string" &&
      typeof value.change === "string" &&
      (value.earlier === undefined ||
        (Array.isArray(value.earlier) &&
          value.earlier.every((c) => typeof c === "string"))))
  );
}

function batchShape(value: unknown): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.every(
        (i) =>
          isMapping(i) &&
          typeof i.key === "string" &&
          typeof i.person === "string" &&
          optionalText(i.ancestor) &&
          optionalStrings(i.ancestors),
      ))
  );
}

function optionalBooleans(
  value: Record<string, unknown>,
  keys: string[],
): boolean {
  return keys.every(
    (key) => value[key] === undefined || typeof value[key] === "boolean",
  );
}

/** Whether a marker field is absent or `true`, as the record's type keeps it. */
function optionalTrue(value: unknown): boolean {
  return value === undefined || value === true;
}

/** Whether the record's boolean marker fields hold their shapes: the ordinary flags, and the one kept only as `true`. */
function booleanFlagsShape(value: Record<string, unknown>): boolean {
  return (
    optionalBooleans(value, [
      "rearmConsumed",
      "pooled",
      "batchStageRoute",
      "codexBypass",
      "headless",
      "expeditedPickup",
      "routineTags",
      "launchCalled",
      "relaunchLockWait",
      "relaunchFailedPickup",
    ]) && optionalTrue(value.escalateConflicts)
  );
}

function optionalProviderExtras(p: Record<string, unknown>): boolean {
  return (
    (p.protocol === undefined || typeof p.protocol === "string") &&
    (p.model === undefined || typeof p.model === "string") &&
    optionalPositiveInteger(p.contextWindow) &&
    optionalStrings(p.allowedHosts)
  );
}

/** Whether `provider` is absent, or a complete record whose harness is the record's vendor's own. */
function optionalProvider(value: Record<string, unknown>): boolean {
  const p = value.provider;
  if (p === undefined) return true;
  if (!isMapping(p)) return false;
  const harness = p.harness;
  return (
    typeof harness === "string" &&
    Object.hasOwn(HARNESS_VENDOR, harness) &&
    HARNESS_VENDOR[harness as Harness] === value.vendor &&
    typeof p.provider === "string" &&
    typeof p.identity === "string" &&
    (p.baseUrl === null || typeof p.baseUrl === "string") &&
    optionalProviderExtras(p)
  );
}

export function isWorkspace(value: unknown): boolean {
  return (
    value === null ||
    (isMapping(value) &&
      typeof value.id === "string" &&
      typeof value.path === "string" &&
      (value.branch === undefined || typeof value.branch === "string"))
  );
}

export function hasStrings(
  value: Record<string, unknown>,
  keys: string[],
): boolean {
  return keys.every((k) => typeof value[k] === "string");
}

export function isAttempt(value: unknown): boolean {
  return (
    isMapping(value) &&
    typeof value.at === "string" &&
    ["sent", "failed", "lost"].includes(value.outcome as string) &&
    typeof value.detail === "string"
  );
}

/** What a record names: a pull request for a drive or a follow-up, an item for a pickup. */
export function namesTarget(value: Record<string, unknown>): boolean {
  if (value.action === "steward")
    return value.pr === null && value.item === null;
  if (value.action === "pickup")
    return typeof value.item === "string" && value.item !== "";
  if (value.action === "epic-accept")
    return (
      value.pr === null && typeof value.item === "string" && value.item !== ""
    );
  return (
    (value.action === "rearm" ||
      value.action === "takeover" ||
      value.action === "followup") &&
    typeof value.pr === "number"
  );
}
