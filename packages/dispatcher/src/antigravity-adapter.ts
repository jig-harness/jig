// Scope: host-side Antigravity named-seat adapter policy, admission checks,
// least-privilege `agy -p` launch plan, structured output & usage parsing,
// stop classification, OAuth redaction, and operator diagnostics. Pure logic
// with no network or process calls, ready for M2/M3 host runtime integration.
import { createHash } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";

/** Distinct billing route classes: never merged and never subject to implicit fallback. */
export type BillingRouteKind =
  | "personal-seat"
  | "api-key"
  | "gateway"
  | "shared-account";

/** Hub workload stages evaluated at admission. */
export type WorkloadStage =
  | "review.respond"
  | "analysis.readonly"
  | "pickup.execute"
  | "conflict.resolve"
  | "ci.repair"
  | "followup.execute";

/** Stages admitted on the initial bounded read-only Antigravity route. */
export type ReadOnlyAntigravityStage = "review.respond" | "analysis.readonly";

export const ANTIGRAVITY_MIN_CLI_VERSION = "1.5.30";

const STRIPPED_ANTIGRAVITY_ENV = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_CLOUD_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "AGY_ADC_AUTH",
  "ANTHROPIC_API_KEY",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "OPENAI_API_KEY",
  "CODEX_API_KEY",
  "GH_TOKEN",
  "GITHUB_TOKEN",
] as const;

export interface ApprovedScopeRule {
  readonly repo: string;
  readonly stage: ReadOnlyAntigravityStage;
  readonly allowedModels: readonly string[];
}

export interface SeatGrant {
  readonly namedUser: string;
  /** Opaque non-PII seat identifier recorded in receipts and Hub evidence. */
  readonly opaqueSeatHandle: string;
  readonly profileDir: string;
  readonly billingRoute: BillingRouteKind;
  readonly consentRecordedAtMs: number;
  readonly grantRevision: number;
  readonly grantExpiresAtMs: number;
  readonly revoked?: boolean;
}

export interface AntigravityRoutePolicy {
  readonly enabled: boolean;
  readonly previousPolicyName: string;
  readonly approvedScopes: readonly ApprovedScopeRule[];
  readonly eligibleHosts: readonly string[];
  readonly seats: readonly SeatGrant[];
}

export interface HostContext {
  readonly hostId: string;
  readonly platform: string;
  readonly isolated: boolean;
  readonly cliVersion: string;
  readonly nativeSignInActive: boolean;
  readonly executionUid: number;
  readonly profileOwnerUid: number;
  readonly profileMode: number;
  readonly quotaWallState: "ok" | "approaching" | "exhausted";
  readonly quotaResetsAtMs: number | null;
  readonly quotaResetSource: string | null;
}

export interface WorkloadAdmissionRequest {
  readonly workId: string;
  readonly attempt: number;
  readonly idempotencyKey: string;
  readonly repo: string;
  readonly stage: WorkloadStage;
  readonly model: string;
  readonly effort?: "low" | "medium" | "high" | "max";
  readonly requestedBillingRoute: BillingRouteKind;
  readonly namedUser: string;
  readonly expectedGrantRevision: number;
  readonly workspaceDir: string;
  readonly outputDir: string;
  readonly snapshotPath: string;
  readonly pluginRoot: string;
  readonly deadlineAtMs: number;
  readonly nowMs: number;
  /** When true, disabled policy holds with a wait explanation instead of restoring the previous route. */
  readonly requireSelectedRoute: boolean;
}

export interface AntigravityReadOnlySettings {
  readonly agentMode: "default";
  readonly toolPermission: "request-review";
  readonly enableTerminalSandbox: true;
  readonly allowNonWorkspaceAccess: false;
  readonly disableSlashCommands: true;
  readonly modelProvider: "";
  readonly permissions: {
    readonly allow: readonly string[];
    readonly deny: readonly string[];
  };
}

export interface AntigravityLaunchSpec {
  readonly program: "agy";
  readonly args: readonly string[];
  readonly cwd: string;
  readonly profileDir: string;
  readonly outputDir: string;
  readonly timeoutSeconds: number;
  readonly strippedEnvVars: readonly string[];
  readonly settings: AntigravityReadOnlySettings;
}

export type HoldCode =
  | "route-disabled"
  | "billing-route-mismatch"
  | "host-ineligible"
  | "unsupported-cli-version"
  | "stage-not-permitted"
  | "scope-not-approved"
  | "model-not-approved"
  | "missing-grant"
  | "expired-grant"
  | "grant-revision-mismatch"
  | "sign-in-missing"
  | "isolation-violation"
  | "quota-exhausted"
  | "deadline-passed";

export type AdmissionDecision =
  | {
      readonly decision: "admit";
      readonly adapterId: "antigravity";
      readonly billingRoute: "personal-seat";
      readonly opaqueSeatHandle: string;
      readonly seatGrantRevision: number;
      readonly launchSpec: AntigravityLaunchSpec;
    }
  | {
      readonly decision: "hold";
      readonly code: HoldCode;
      readonly explanation: string;
    }
  | {
      readonly decision: "restore-previous-policy";
      readonly restoredPolicy: string;
      readonly explanation: string;
    };

export type ExecutionOutcomeClass =
  | "success"
  | "missing-or-expired-sign-in"
  | "permission-refusal"
  | "quota-exhausted"
  | "timeout-or-cancelled"
  | "failure-after-launch"
  | "malformed-or-incomplete-output";

export interface RawExecutionResult {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface RecordedUsage {
  readonly source: "agy-json-envelope" | "agy-stream-json-result";
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number | null;
  readonly cacheWriteTokens: null;
  readonly costUsd: null;
}

export interface RecordedQuotaReset {
  readonly resetsAt: string;
  readonly source: "cli-error-output" | "agy-usage-json";
}

export interface InterpretedExecution {
  readonly outcome: ExecutionOutcomeClass;
  readonly summary: string;
  readonly structuredResultDigest: string | null;
  readonly usage: RecordedUsage | null;
  readonly quotaReset: RecordedQuotaReset | null;
}

export interface OperatorDiagnostics {
  readonly routeStatus: "admitted" | "waiting" | "restored-previous-policy";
  readonly code: string;
  readonly explanation: string;
  readonly cliVersion: string;
  readonly minimumCliVersion: string;
  readonly enabled: boolean;
  readonly previousPolicyName: string;
}

const RAW_OAUTH_DETECTORS: readonly RegExp[] = [
  /(?<![A-Za-z0-9._-])ya29\.[A-Za-z0-9._-]{8,}(?![A-Za-z0-9._-])/,
  /(?<![A-Za-z0-9._-])1\/\/[A-Za-z0-9._-]{8,}(?![A-Za-z0-9._-])/,
  /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}(?![A-Za-z0-9_-])/,
  /\bBearer\s+(?!\[redacted-[a-z-]+\])[A-Za-z0-9._~+/=-]{8,}(?![A-Za-z0-9._~+/=-])/i,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}(?![A-Za-z0-9_-])/,
  /(\\?"(?:access_token|refresh_token|id_token|client_secret|oauth_token)\\?"\s*:\s*\\?")(?!\[redacted-[a-z-]+\]\\?")[^"\\]+(\\?")/i,
  /\b((?:access_token|refresh_token|id_token|client_secret|oauth_token)\s*=\s*)(?:"(?!\[redacted-[a-z-]+\]")[^"]*"|'(?!\[redacted-[a-z-]+\]')[^']*'|(?!\[redacted-[a-z-]+\])[^\s"'`,;}\]]+)/i,
];

const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const UNSAFE_RULE_PATH_RE = /[()*\p{Cc}]/u;
const ALLOWED_EFFORTS = new Set(["low", "medium", "high", "max"]);

/** Scrub raw OAuth tokens, JWTs, API keys, and credential assignments from any diagnostic or receipt field. */
export function redactOAuthSecrets(text: string): string {
  return text
    .replace(
      /(?<![A-Za-z0-9._-])ya29\.[A-Za-z0-9._-]{8,}(?![A-Za-z0-9._-])/g,
      "[redacted-oauth]",
    )
    .replace(
      /(?<![A-Za-z0-9._-])1\/\/[A-Za-z0-9._-]{8,}(?![A-Za-z0-9._-])/g,
      "[redacted-oauth]",
    )
    .replace(
      /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}(?![A-Za-z0-9_-])/g,
      "[redacted-api-key]",
    )
    .replace(
      /\bBearer\s+(?!\[redacted-[a-z-]+\])[A-Za-z0-9._~+/=-]{8,}(?![A-Za-z0-9._~+/=-])/gi,
      "Bearer [redacted-oauth]",
    )
    .replace(
      /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}(?![A-Za-z0-9_-])/g,
      "[redacted-jwt]",
    )
    .replace(
      /(\\?"(?:access_token|refresh_token|id_token|client_secret|oauth_token)\\?"\s*:\s*\\?")[^"\\]+(\\?")/gi,
      "$1[redacted-oauth]$2",
    )
    .replace(
      /\b((?:access_token|refresh_token|id_token|client_secret|oauth_token)\s*=\s*)(?:"(?!\[redacted-[a-z-]+\]")[^"]*"|'(?!\[redacted-[a-z-]+\]')[^']*'|(?!\[redacted-[a-z-]+\])[^\s"'`,;}\]]+)/gi,
      "$1[redacted-oauth]",
    );
}

/** Scrub raw OAuth values and private email addresses, normalizing whitespace to a bounded summary. */
export function redactSummaryText(text: string, maxChars = 320): string {
  return redactOAuthSecrets(text)
    .replace(EMAIL_RE, "[redacted-email]")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

/** Whether `text` contains an unredacted raw OAuth token, JWT, API key, or credential assignment. */
export function hasRawOAuthSecret(text: string): boolean {
  return RAW_OAUTH_DETECTORS.some((pattern) => pattern.test(text));
}

function pathsOverlap(a: string, b: string): boolean {
  const ab = relative(a, b);
  const ba = relative(b, a);
  const inside = (rel: string) =>
    !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
  return inside(ab) || inside(ba);
}

/** Validate `cliVersion` against `>= 1.5.30, < 2.0.0`, returning an explanation when unsupported. */
function checkAntigravityCliVersion(version: string): string | null {
  const match =
    /\bv?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?\b/.exec(
      version,
    );
  if (match === null)
    return `Antigravity CLI version "${version}" could not be parsed (requires >= ${ANTIGRAVITY_MIN_CLI_VERSION}, < 2.0.0)`;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const pre = match[4];
  const [minMajor = 1, minMinor = 5, minPatch = 30] =
    ANTIGRAVITY_MIN_CLI_VERSION.split(".").map(Number);
  if (
    major < minMajor ||
    (major === minMajor && minor < minMinor) ||
    (major === minMajor &&
      minor === minMinor &&
      (patch < minPatch || (patch === minPatch && pre !== undefined)))
  )
    return `Antigravity CLI ${major}.${minor}.${patch}${pre === undefined ? "" : `-${pre}`} is below minimum supported ${ANTIGRAVITY_MIN_CLI_VERSION}; workload waits until upgraded`;
  if (major > minMajor)
    return `Antigravity CLI ${major}.${minor}.${patch} is outside supported 1.x line (requires >= ${ANTIGRAVITY_MIN_CLI_VERSION}, < 2.0.0); workload waits`;
  return null;
}

function hold(code: HoldCode, explanation: string): AdmissionDecision {
  return { decision: "hold", code, explanation };
}

function checkHostAndVersion(
  policy: AntigravityRoutePolicy,
  host: HostContext,
): AdmissionDecision | null {
  if (
    host.platform !== "linux" ||
    !host.isolated ||
    !policy.eligibleHosts.includes(host.hostId)
  )
    return hold(
      "host-ineligible",
      `host "${host.hostId}" (${host.platform}, isolated=${String(host.isolated)}) is not an eligible isolated Linux execution host`,
    );
  const versionProblem = checkAntigravityCliVersion(host.cliVersion);
  if (versionProblem !== null)
    return hold("unsupported-cli-version", versionProblem);
  return null;
}

function checkScopeAndStage(
  request: WorkloadAdmissionRequest,
  policy: AntigravityRoutePolicy,
): AdmissionDecision | null {
  if (
    request.stage !== "review.respond" &&
    request.stage !== "analysis.readonly"
  )
    return hold(
      "stage-not-permitted",
      `stage "${request.stage}" is outside the bounded read-only Antigravity route (review.respond, analysis.readonly only)`,
    );
  const scope = policy.approvedScopes.find(
    (rule) => rule.repo === request.repo && rule.stage === request.stage,
  );
  if (scope === undefined)
    return hold(
      "scope-not-approved",
      `no explicit Antigravity policy approves (${request.repo}, ${request.stage})`,
    );
  if (!scope.allowedModels.includes(request.model))
    return hold(
      "model-not-approved",
      `model "${request.model}" is not approved for (${request.repo}, ${request.stage})`,
    );
  if (request.effort !== undefined && !ALLOWED_EFFORTS.has(request.effort))
    return hold(
      "model-not-approved",
      `effort "${request.effort}" is outside the supported effort set`,
    );
  return null;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function isSafeNonNegInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function checkSeatGrantTiming(
  request: WorkloadAdmissionRequest,
  seat: SeatGrant,
): AdmissionDecision | null {
  if (
    !isSafeNonNegInt(seat.grantRevision) ||
    seat.grantRevision < 1 ||
    !isSafeNonNegInt(request.expectedGrantRevision) ||
    seat.grantRevision !== request.expectedGrantRevision
  )
    return hold(
      "grant-revision-mismatch",
      `seat grant revision ${String(seat.grantRevision)} does not match expected revision ${String(request.expectedGrantRevision)}`,
    );
  if (
    !isPositiveFinite(seat.grantExpiresAtMs) ||
    !isPositiveFinite(request.nowMs) ||
    seat.grantExpiresAtMs <= request.nowMs
  )
    return hold(
      "expired-grant",
      `seat grant for "${seat.opaqueSeatHandle}" expired before admission`,
    );
  return null;
}

function checkSeatAndIsolation(
  request: WorkloadAdmissionRequest,
  policy: AntigravityRoutePolicy,
  host: HostContext,
):
  | { readonly ok: true; readonly seat: SeatGrant }
  | { readonly ok: false; readonly hold: AdmissionDecision } {
  if (request.requestedBillingRoute !== "personal-seat")
    return {
      ok: false,
      hold: hold(
        "billing-route-mismatch",
        `billing route "${request.requestedBillingRoute}" is distinct from "personal-seat"; no implicit fallback is permitted`,
      ),
    };
  const seat = policy.seats.find((s) => s.namedUser === request.namedUser);
  if (
    seat === undefined ||
    seat.revoked === true ||
    !isPositiveFinite(seat.consentRecordedAtMs)
  )
    return {
      ok: false,
      hold: hold(
        "missing-grant",
        "no active authorized seat grant with user consent exists for the requested user",
      ),
    };
  if (seat.billingRoute !== "personal-seat")
    return {
      ok: false,
      hold: hold(
        "billing-route-mismatch",
        `seat "${seat.opaqueSeatHandle}" carries billing route "${seat.billingRoute}", not "personal-seat"`,
      ),
    };
  const timingFail = checkSeatGrantTiming(request, seat);
  if (timingFail !== null) return { ok: false, hold: timingFail };
  if (!host.nativeSignInActive)
    return {
      ok: false,
      hold: hold(
        "sign-in-missing",
        `native agy sign-in is missing or expired for "${seat.opaqueSeatHandle}"; interactive agy login is required`,
      ),
    };
  const isolationProblem = checkProfileIsolation(request, policy, seat, host);
  if (isolationProblem !== null) return { ok: false, hold: isolationProblem };
  return { ok: true, seat };
}

function isValidIsolatedPath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "" &&
    value === value.trim() &&
    !value.endsWith("/") &&
    !value.split("/").includes("..") &&
    !UNSAFE_RULE_PATH_RE.test(value) &&
    isAbsolute(value)
  );
}

function anyPairOverlaps(paths: readonly string[]): boolean {
  for (let i = 0; i < paths.length; i += 1) {
    const left = paths[i];
    if (left === undefined) continue;
    for (let j = i + 1; j < paths.length; j += 1) {
      const right = paths[j];
      if (right !== undefined && pathsOverlap(left, right)) return true;
    }
  }
  return false;
}

function checkProfileIsolation(
  request: WorkloadAdmissionRequest,
  policy: AntigravityRoutePolicy,
  seat: SeatGrant,
  host: HostContext,
): AdmissionDecision | null {
  const paths = [
    seat.profileDir,
    request.workspaceDir,
    request.outputDir,
    request.snapshotPath,
    request.pluginRoot,
  ];
  if (!paths.every(isValidIsolatedPath))
    return hold(
      "isolation-violation",
      "profile, workspace, output, snapshot, and plugin paths must be clean absolute paths",
    );
  const validUidAndMode =
    isSafeNonNegInt(host.executionUid) &&
    isSafeNonNegInt(host.profileOwnerUid) &&
    host.profileOwnerUid === host.executionUid &&
    isSafeNonNegInt(host.profileMode) &&
    (host.profileMode & 0o7777) === 0o700;
  if (!validUidAndMode)
    return hold(
      "isolation-violation",
      "personal profile must be owned by the execution user with private 0700 permissions",
    );
  if (anyPairOverlaps(paths))
    return hold(
      "isolation-violation",
      "personal profile, workspace, output directory, snapshot, and plugin must be strictly disjoint",
    );
  const collidesWithOtherUser = policy.seats.some(
    (other) =>
      other.namedUser !== seat.namedUser &&
      pathsOverlap(other.profileDir, seat.profileDir),
  );
  if (collidesWithOtherUser)
    return hold(
      "isolation-violation",
      "personal profile directory overlaps another user's seat profile",
    );
  return null;
}

function buildLaunchSpec(
  request: WorkloadAdmissionRequest,
  seat: SeatGrant,
): AntigravityLaunchSpec {
  const timeoutSeconds = Math.max(
    1,
    Math.ceil((request.deadlineAtMs - request.nowMs) / 1_000),
  );
  const isOrchestrator = /^(?:gemini-pro-orchestrator|orchestrator\b)/i.test(
    request.model.trim(),
  );
  const settings: AntigravityReadOnlySettings = {
    agentMode: "default",
    toolPermission: "request-review",
    enableTerminalSandbox: true,
    allowNonWorkspaceAccess: false,
    disableSlashCommands: true,
    modelProvider: "",
    permissions: {
      allow: [
        `read_file(${request.workspaceDir})`,
        `read_file(${request.snapshotPath})`,
        `read_file(${request.pluginRoot})`,
        `write_file(${request.outputDir})`,
      ],
      deny: [
        "command(*)",
        "unsandboxed(*)",
        "mcp(*)",
        "read_url(*)",
        "execute_url(*)",
        "download_url(*)",
        `write_file(${request.workspaceDir})`,
        `write_file(${request.snapshotPath})`,
        `write_file(${request.pluginRoot})`,
        `read_file(${seat.profileDir})`,
        `write_file(${seat.profileDir})`,
      ],
    },
  };
  return {
    program: "agy",
    args: [
      "--output-format",
      "json",
      "--no-server",
      "--sandbox",
      "--disable-slash-commands",
      "--print-timeout",
      `${timeoutSeconds}s`,
      "--model",
      request.model,
      ...(request.effort === undefined || isOrchestrator
        ? []
        : ["--effort", request.effort]),
      "--add-dir",
      request.outputDir,
      "-p",
      "<bounded-task-prompt>",
    ],
    cwd: request.workspaceDir,
    profileDir: seat.profileDir,
    outputDir: request.outputDir,
    timeoutSeconds,
    strippedEnvVars: STRIPPED_ANTIGRAVITY_ENV,
    settings,
  };
}

/** Evaluate every pre-claim requirement for an Antigravity named-seat Hub workload. */
export function evaluateAntigravityAdmission(
  request: WorkloadAdmissionRequest,
  policy: AntigravityRoutePolicy,
  host: HostContext,
): AdmissionDecision {
  if (!policy.enabled) {
    return request.requireSelectedRoute
      ? hold(
          "route-disabled",
          `Antigravity named-seat route is disabled in configuration; workload waits until enabled (previous routing policy: ${policy.previousPolicyName})`,
        )
      : {
          decision: "restore-previous-policy",
          restoredPolicy: policy.previousPolicyName,
          explanation: `Antigravity named-seat route is disabled; restored previous routing policy "${policy.previousPolicyName}" for new claims`,
        };
  }
  if (
    !isPositiveFinite(request.nowMs) ||
    !isPositiveFinite(request.deadlineAtMs) ||
    request.deadlineAtMs <= request.nowMs
  )
    return hold("deadline-passed", "attempt deadline has already elapsed");
  const hostFail = checkHostAndVersion(policy, host);
  if (hostFail !== null) return hostFail;
  const scopeFail = checkScopeAndStage(request, policy);
  if (scopeFail !== null) return scopeFail;
  const seatCheck = checkSeatAndIsolation(request, policy, host);
  if (!seatCheck.ok) return seatCheck.hold;
  const quotaCleared =
    isPositiveFinite(host.quotaResetsAtMs) &&
    host.quotaResetsAtMs <= request.nowMs;
  if (host.quotaWallState === "exhausted" && !quotaCleared)
    return hold(
      "quota-exhausted",
      `seat "${seatCheck.seat.opaqueSeatHandle}" quota is exhausted (reset: ${host.quotaResetsAtMs === null || !Number.isFinite(host.quotaResetsAtMs) ? "unknown" : String(host.quotaResetsAtMs)}, source: ${host.quotaResetSource ?? "unknown"})`,
    );
  return {
    decision: "admit",
    adapterId: "antigravity",
    billingRoute: "personal-seat",
    opaqueSeatHandle: seatCheck.seat.opaqueSeatHandle,
    seatGrantRevision: seatCheck.seat.grantRevision,
    launchSpec: buildLaunchSpec(request, seatCheck.seat),
  };
}

const ISO_TS_RE = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\b/;
const PERM_RE =
  /\b(?:soft-denied|requires approval|permission denied|blocked by deny rule|not allowed by permissions)\b/i;
const AUTH_RE =
  /\b(?:authentication required|not signed in|sign[- ]?in (?:required|expired)|token expired|unauthenticated|401\b)\b/i;
const QUOTA_RE =
  /\b(?:429\b|resource_exhausted|quota exhausted|quota exceeded|rate limit(?:ed)?|too many requests|out of prepaid ai credits|spending limit reached)\b/i;
const TIMEOUT_RE =
  /\b(?:context deadline exceeded|timed? ?out|print[- ]?timeout|canceled|cancelled|interrupted)\b/i;

type JsonObjectResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly problem: string };

type ParsedEnvelopeResult =
  | {
      readonly ok: true;
      readonly value: Record<string, unknown>;
      readonly source: RecordedUsage["source"];
    }
  | { readonly ok: false; readonly problem: string };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonObject(text: string): JsonObjectResult {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{"))
    return { ok: false, problem: "not a JSON object" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    return {
      ok: false,
      problem: error instanceof Error ? error.message : String(error),
    };
  }
  return isPlainRecord(parsed)
    ? { ok: true, value: parsed }
    : { ok: false, problem: "root value is not a JSON object" };
}

function unwrapStreamEnvelope(
  obj: Record<string, unknown>,
): ParsedEnvelopeResult | null {
  if (obj.event === "result") {
    return isPlainRecord(obj.result)
      ? { ok: true, value: obj.result, source: "agy-stream-json-result" }
      : {
          ok: false,
          problem: "stream-json result event has no object payload",
        };
  }
  return typeof obj.status === "string"
    ? { ok: true, value: obj, source: "agy-json-envelope" }
    : null;
}

function parseNdjsonEnvelope(trimmed: string): ParsedEnvelopeResult {
  let last: ParsedEnvelopeResult | null = null;
  for (const rawLine of trimmed.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    const parsed = parseJsonObject(line);
    if (!parsed.ok) return parsed;
    const unwrapped = unwrapStreamEnvelope(parsed.value);
    if (unwrapped === null) continue;
    if (!unwrapped.ok) return unwrapped;
    last = unwrapped;
  }
  return last ?? { ok: false, problem: "no terminal JSON result envelope" };
}

/** Parse a single-line/pretty-printed JSON envelope or NDJSON stream-json result, failing closed on malformed JSON. */
function parseOutputEnvelope(stdout: string): ParsedEnvelopeResult {
  const trimmed = stdout.trim();
  if (trimmed === "") return { ok: false, problem: "empty stdout" };
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const whole = parseJsonObject(trimmed);
    if (whole.ok) {
      return (
        unwrapStreamEnvelope(whole.value) ?? {
          ok: false,
          problem: "JSON object missing status",
        }
      );
    }
    if (!trimmed.includes("\n")) return whole;
  }
  return parseNdjsonEnvelope(trimmed);
}

function nonNegInt(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    Number.isFinite(value) &&
    value >= 0
    ? value
    : null;
}

function extractUsage(
  raw: Record<string, unknown>,
  source: RecordedUsage["source"],
): RecordedUsage | null {
  const usage =
    typeof raw.usage === "object" &&
    raw.usage !== null &&
    !Array.isArray(raw.usage)
      ? (raw.usage as Record<string, unknown>)
      : null;
  if (usage === null) return null;
  const inputTokens = nonNegInt(usage.input_tokens);
  const outputTokens = nonNegInt(usage.output_tokens);
  if (inputTokens === null || outputTokens === null) return null;
  const cacheReadTokens =
    usage.cache_read_tokens === undefined
      ? null
      : nonNegInt(usage.cache_read_tokens);
  return {
    source,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens: null,
    costUsd: null,
  };
}

function extractQuotaReset(text: string): RecordedQuotaReset | null {
  const found = ISO_TS_RE.exec(text);
  return found?.[1] === undefined
    ? null
    : { resetsAt: found[1], source: "cli-error-output" };
}

function nonJsonStdout(stdout: string): string {
  const trimmed = stdout.trim();
  if (
    trimmed.startsWith("{") &&
    trimmed.endsWith("}") &&
    parseJsonObject(trimmed).ok
  )
    return "";
  return stdout
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("{"))
    .join("\n")
    .trim();
}

function summaryExcerpt(text: string, pattern?: RegExp): string {
  const scrubbed = redactOAuthSecrets(text).replace(
    EMAIL_RE,
    "[redacted-email]",
  );
  const match = pattern?.exec(scrubbed);
  const slice =
    match !== null && match !== undefined
      ? scrubbed.slice(
          Math.max(0, match.index - 80),
          Math.max(0, match.index - 80) + 320,
        )
      : scrubbed;
  return slice.replace(/\s+/g, " ").trim().slice(0, 320);
}

function failedExecution(
  outcome: ExecutionOutcomeClass,
  summary: string,
  quotaReset: RecordedQuotaReset | null = null,
): InterpretedExecution {
  return {
    outcome,
    summary,
    structuredResultDigest: null,
    usage: null,
    quotaReset,
  };
}

function interpretNonEnvelope(
  execution: RawExecutionResult,
  untruncatedStderr: string,
  problem: string,
): InterpretedExecution {
  const untruncatedCombined = [
    untruncatedStderr.trim(),
    redactOAuthSecrets(execution.stdout).trim(),
  ]
    .filter((part) => part !== "")
    .join(" | ");
  const outcome: ExecutionOutcomeClass =
    execution.exitCode === 0
      ? "malformed-or-incomplete-output"
      : classifyTextOutcome(untruncatedCombined);
  const summaryDetail = summaryExcerpt(untruncatedCombined);
  return failedExecution(
    outcome,
    execution.exitCode === 0
      ? `malformed or incomplete JSON envelope (${redactSummaryText(problem, 240)})`
      : `failed after launch (exit ${execution.exitCode})${summaryDetail ? `: ${summaryDetail.slice(0, 240)}` : ""}`,
    outcome === "quota-exhausted"
      ? extractQuotaReset(`${execution.stderr}\n${execution.stdout}`)
      : null,
  );
}

/** Interpret a completed or failed `agy -p` execution into a closed outcome, usage, and redacted summary. */
export function interpretAntigravityExecution(
  execution: RawExecutionResult,
): InterpretedExecution {
  const fullStderr = redactOAuthSecrets(execution.stderr);
  const shortStderr = summaryExcerpt(fullStderr);
  if (execution.exitCode === null || execution.signal !== null)
    return failedExecution(
      "timeout-or-cancelled",
      `process stopped by ${execution.signal ?? "deadline"}${shortStderr ? `: ${shortStderr}` : ""}`,
    );
  if (PERM_RE.test(fullStderr))
    return failedExecution(
      "permission-refusal",
      `permission refusal: ${summaryExcerpt(fullStderr, PERM_RE)}`,
    );
  const fullNonJsonOut = redactOAuthSecrets(nonJsonStdout(execution.stdout));
  if (fullNonJsonOut !== "" && PERM_RE.test(fullNonJsonOut))
    return failedExecution(
      "permission-refusal",
      `permission refusal: ${summaryExcerpt(fullNonJsonOut, PERM_RE)}`,
    );
  const envelope = parseOutputEnvelope(execution.stdout);
  if (!envelope.ok)
    return interpretNonEnvelope(execution, fullStderr, envelope.problem);
  return interpretEnvelope(
    execution.exitCode,
    envelope.value,
    envelope.source,
    fullStderr,
  );
}

function classifyTextOutcome(text: string): ExecutionOutcomeClass {
  if (AUTH_RE.test(text)) return "missing-or-expired-sign-in";
  if (PERM_RE.test(text)) return "permission-refusal";
  if (QUOTA_RE.test(text)) return "quota-exhausted";
  if (TIMEOUT_RE.test(text)) return "timeout-or-cancelled";
  return "failure-after-launch";
}

function interpretEnvelope(
  exitCode: number,
  envelope: Record<string, unknown>,
  usageSource: RecordedUsage["source"],
  fullStderr: string,
): InterpretedExecution {
  const status = typeof envelope.status === "string" ? envelope.status : "";
  const rawError = typeof envelope.error === "string" ? envelope.error : "";
  const fullError = redactOAuthSecrets(rawError);
  const fullCombined = [fullError.trim(), fullStderr.trim()]
    .filter((s) => s !== "")
    .join(" | ");
  const shortError = summaryExcerpt(fullError);
  const shortStderr = summaryExcerpt(fullStderr);
  if (fullError !== "" && PERM_RE.test(fullError))
    return failedExecution(
      "permission-refusal",
      `permission refusal: ${summaryExcerpt(fullError, PERM_RE)}`,
    );
  if (status === "CANCELED" || status === "INTERRUPTED")
    return failedExecution(
      "timeout-or-cancelled",
      shortError || shortStderr || `ended with status ${status}`,
    );
  if (status !== "SUCCESS" || exitCode !== 0) {
    const outcome = classifyTextOutcome(fullCombined);
    return failedExecution(
      outcome,
      shortError ||
        shortStderr ||
        `ended with status ${redactSummaryText(status || "unknown", 64)} (exit ${exitCode})`,
      outcome === "quota-exhausted"
        ? extractQuotaReset(`${rawError}\n${fullStderr}`)
        : null,
    );
  }
  const usage = extractUsage(envelope, usageSource);
  const structured = envelope.structured_output;
  if (usage === null || !isPlainRecord(structured)) {
    return {
      outcome: "malformed-or-incomplete-output",
      summary:
        "missing validated structured_output or token usage in SUCCESS envelope",
      structuredResultDigest: null,
      usage,
      quotaReset: null,
    };
  }
  const digest = `sha256:${createHash("sha256")
    .update(JSON.stringify(structured), "utf8")
    .digest("hex")}`;
  return {
    outcome: "success",
    summary: "bounded read-only result validated",
    structuredResultDigest: digest,
    usage,
    quotaReset: null,
  };
}

/** Produce operator-facing diagnostics explaining admission, wait reason, or restored routing policy. */
export function diagnoseAntigravityAdmission(
  decision: AdmissionDecision,
  policy: AntigravityRoutePolicy,
  host: HostContext,
): OperatorDiagnostics {
  if (decision.decision === "admit") {
    return {
      routeStatus: "admitted",
      code: "admitted",
      explanation: `admitted personal-seat workload on host "${host.hostId}" (agy ${host.cliVersion})`,
      cliVersion: host.cliVersion,
      minimumCliVersion: ANTIGRAVITY_MIN_CLI_VERSION,
      enabled: policy.enabled,
      previousPolicyName: policy.previousPolicyName,
    };
  }
  if (decision.decision === "restore-previous-policy") {
    return {
      routeStatus: "restored-previous-policy",
      code: "route-disabled",
      explanation: decision.explanation,
      cliVersion: host.cliVersion,
      minimumCliVersion: ANTIGRAVITY_MIN_CLI_VERSION,
      enabled: policy.enabled,
      previousPolicyName: policy.previousPolicyName,
    };
  }
  return {
    routeStatus: "waiting",
    code: decision.code,
    explanation: decision.explanation,
    cliVersion: host.cliVersion,
    minimumCliVersion: ANTIGRAVITY_MIN_CLI_VERSION,
    enabled: policy.enabled,
    previousPolicyName: policy.previousPolicyName,
  };
}
