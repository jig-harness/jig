// Scope: pure dispatcher handler for admitting, grant-rechecking, settling,
// and diagnosing native Antigravity named-seat workloads. Mapped to the
// obligation `dispatcher.admit-antigravity-workload` in packages/boundaries.json.
import type {
  AdmissionDecision,
  AntigravityRoutePolicy,
  HostContext,
  OperatorDiagnostics,
  RawExecutionResult,
  WorkloadAdmissionRequest,
} from "../antigravity-adapter.ts";
import { createAttemptLedger, type RunReceipt } from "../attempt-ledger.ts";
import { createDefaultHostHarnessRegistry } from "../harness-registry.ts";

const REGISTRY = createDefaultHostHarnessRegistry();

/** Normal host pre-claim admission entry point for an Antigravity workload. */
export function admitAntigravityWorkload(
  request: WorkloadAdmissionRequest,
  policy: AntigravityRoutePolicy,
  host: HostContext,
): AdmissionDecision {
  const adapter = REGISTRY.get("antigravity");
  if (adapter === undefined)
    return {
      decision: "hold",
      code: "route-disabled",
      explanation: "antigravity host harness adapter is not registered",
    };
  return adapter.evaluatePreClaim(request, policy, host);
}

export interface AntigravityFixtureScenario {
  readonly request: WorkloadAdmissionRequest;
  readonly policy: AntigravityRoutePolicy;
  readonly host: HostContext;
  readonly recheckPolicy?: AntigravityRoutePolicy;
  readonly recheckHost?: HostContext;
  readonly execution: RawExecutionResult;
}

export interface AntigravityFixtureResult {
  readonly admission: AdmissionDecision;
  readonly grantRecheck: {
    readonly ok: boolean;
    readonly reason: string;
  };
  readonly receipt: RunReceipt | null;
  readonly diagnostics: OperatorDiagnostics;
}

const BILLING_ROUTES = new Set([
  "api-key",
  "gateway",
  "shared-account",
  "personal-seat",
]);
const WORKLOAD_STAGES = new Set([
  "review.respond",
  "analysis.readonly",
  "pickup.execute",
  "conflict.resolve",
  "ci.repair",
  "followup.execute",
]);
const QUOTA_STATES = new Set(["ok", "approaching", "exhausted"]);
const EFFORT_LEVELS = new Set(["low", "medium", "high", "max"]);

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const isStr = (v: unknown): v is string => typeof v === "string";
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isNum = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);
const isStrList = (v: unknown): v is string[] =>
  Array.isArray(v) && v.every(isStr);
const hasStrings = (
  obj: Record<string, unknown>,
  keys: readonly string[],
): boolean => keys.every((key) => isStr(obj[key]));
const hasNums = (
  obj: Record<string, unknown>,
  keys: readonly string[],
): boolean => keys.every((key) => isNum(obj[key]));

const REQUEST_STR_KEYS = [
  "workId",
  "idempotencyKey",
  "repo",
  "stage",
  "model",
  "namedUser",
  "requestedBillingRoute",
  "workspaceDir",
  "outputDir",
  "snapshotPath",
  "pluginRoot",
] as const;
const REQUEST_NUM_KEYS = [
  "attempt",
  "expectedGrantRevision",
  "deadlineAtMs",
  "nowMs",
] as const;
const HOST_STR_KEYS = [
  "hostId",
  "platform",
  "cliVersion",
  "quotaWallState",
] as const;
const HOST_NUM_KEYS = [
  "profileOwnerUid",
  "executionUid",
  "profileMode",
] as const;

function isValidSeat(raw: unknown): boolean {
  if (!isObjectRecord(raw)) return false;
  return (
    hasStrings(raw, [
      "namedUser",
      "opaqueSeatHandle",
      "profileDir",
      "billingRoute",
    ]) &&
    hasNums(raw, [
      "consentRecordedAtMs",
      "grantRevision",
      "grantExpiresAtMs",
    ]) &&
    BILLING_ROUTES.has(raw.billingRoute as string) &&
    (raw.revoked === undefined || isBool(raw.revoked))
  );
}

function isValidScope(raw: unknown): boolean {
  if (!isObjectRecord(raw)) return false;
  return (
    isStr(raw.repo) &&
    (raw.stage === "review.respond" || raw.stage === "analysis.readonly") &&
    isStrList(raw.allowedModels)
  );
}

function isValidRequest(raw: unknown): boolean {
  if (!isObjectRecord(raw)) return false;
  return (
    hasStrings(raw, REQUEST_STR_KEYS) &&
    hasNums(raw, REQUEST_NUM_KEYS) &&
    (raw.workId as string).trim() !== "" &&
    (raw.idempotencyKey as string).trim() !== "" &&
    Number.isSafeInteger(raw.attempt) &&
    (raw.attempt as number) >= 1 &&
    WORKLOAD_STAGES.has(raw.stage as string) &&
    BILLING_ROUTES.has(raw.requestedBillingRoute as string) &&
    isBool(raw.requireSelectedRoute) &&
    (raw.effort === undefined ||
      (isStr(raw.effort) && EFFORT_LEVELS.has(raw.effort)))
  );
}

function isValidPolicy(raw: unknown): boolean {
  if (!isObjectRecord(raw)) return false;
  return (
    isBool(raw.enabled) &&
    isStr(raw.previousPolicyName) &&
    Array.isArray(raw.approvedScopes) &&
    raw.approvedScopes.every(isValidScope) &&
    isStrList(raw.eligibleHosts) &&
    Array.isArray(raw.seats) &&
    raw.seats.every(isValidSeat)
  );
}

function isValidHost(raw: unknown): boolean {
  if (!isObjectRecord(raw)) return false;
  return (
    hasStrings(raw, HOST_STR_KEYS) &&
    hasNums(raw, HOST_NUM_KEYS) &&
    isBool(raw.isolated) &&
    isBool(raw.nativeSignInActive) &&
    QUOTA_STATES.has(raw.quotaWallState as string) &&
    (raw.quotaResetsAtMs === null || isNum(raw.quotaResetsAtMs)) &&
    (raw.quotaResetSource === null || isStr(raw.quotaResetSource))
  );
}

function isValidExecution(raw: unknown): boolean {
  if (!isObjectRecord(raw)) return false;
  return (
    (raw.exitCode === null || isNum(raw.exitCode)) &&
    (raw.signal === null || isStr(raw.signal)) &&
    isStr(raw.stdout) &&
    isStr(raw.stderr)
  );
}

/** Validate a decoded JSON value as an Antigravity fixture scenario (all nested fields checked). */
export function parseAntigravityFixtureScenario(
  raw: unknown,
): AntigravityFixtureScenario | null {
  if (!isObjectRecord(raw)) return null;
  const valid =
    isValidRequest(raw.request) &&
    isValidPolicy(raw.policy) &&
    isValidHost(raw.host) &&
    isValidExecution(raw.execution) &&
    (raw.recheckPolicy === undefined || isValidPolicy(raw.recheckPolicy)) &&
    (raw.recheckHost === undefined || isValidHost(raw.recheckHost));
  return valid ? (raw as unknown as AntigravityFixtureScenario) : null;
}

/**
 * Controlled end-to-end host demonstration: pre-claim admission, durable
 * attempt reservation with pinned payer, pre-launch grant + payer recheck,
 * execution settlement into a redacted run receipt, and operator diagnostics.
 */
export function runAntigravityFixtureScenario(
  scenario: AntigravityFixtureScenario,
): AntigravityFixtureResult {
  const adapter = REGISTRY.get("antigravity");
  const admission = admitAntigravityWorkload(
    scenario.request,
    scenario.policy,
    scenario.host,
  );
  const diagnostics =
    adapter !== undefined
      ? adapter.diagnose(admission, scenario.policy, scenario.host)
      : {
          routeStatus: "waiting" as const,
          code: "route-disabled",
          explanation: "antigravity adapter is not registered",
          cliVersion: scenario.host.cliVersion,
          minimumCliVersion: "1.5.30",
          enabled: scenario.policy.enabled,
          previousPolicyName: scenario.policy.previousPolicyName,
        };
  if (admission.decision !== "admit" || adapter === undefined) {
    return {
      admission,
      grantRecheck: {
        ok: false,
        reason: "pre-claim admission did not grant launch",
      },
      receipt: null,
      diagnostics,
    };
  }
  const ledger = createAttemptLedger();
  const reserved = ledger.reserve(
    scenario.request,
    scenario.policy,
    scenario.host,
  );
  if (!reserved.ok) {
    return {
      admission,
      grantRecheck: { ok: false, reason: reserved.reason },
      receipt: null,
      diagnostics,
    };
  }
  const recheckPolicy = scenario.recheckPolicy ?? scenario.policy;
  const recheckHost = scenario.recheckHost ?? scenario.host;
  const recheck = adapter.evaluatePreClaim(
    scenario.request,
    recheckPolicy,
    recheckHost,
  );
  if (recheck.decision !== "admit") {
    return {
      admission,
      grantRecheck: { ok: false, reason: recheck.explanation },
      receipt: null,
      diagnostics: adapter.diagnose(recheck, recheckPolicy, recheckHost),
    };
  }
  const payerCheck = ledger.verifyInFlightPayer(
    scenario.request.workId,
    scenario.request.attempt,
    scenario.request.idempotencyKey,
    recheck.adapterId,
    recheck.opaqueSeatHandle,
    recheck.billingRoute,
    recheck.launchSpec.profileDir,
    recheck.seatGrantRevision,
  );
  if (!payerCheck.ok) {
    return {
      admission,
      grantRecheck: { ok: false, reason: payerCheck.reason },
      receipt: null,
      diagnostics: {
        ...diagnostics,
        routeStatus: "waiting",
        code: payerCheck.code,
        explanation: payerCheck.reason,
      },
    };
  }
  const interpreted = adapter.interpretExecution(scenario.execution);
  const receipt = ledger.settle(
    scenario.request.workId,
    scenario.request.attempt,
    scenario.request.idempotencyKey,
    interpreted,
    scenario.request.nowMs,
  );
  return {
    admission,
    grantRecheck: { ok: true, reason: "grant and host verified before launch" },
    receipt,
    diagnostics,
  };
}
