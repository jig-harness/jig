/**
 * Output parsing, usage extraction, quota reading, stop classification,
 * permission refusal scanning, and raw OAuth secret redaction for Google's
 * unmodified Antigravity CLI (`agy -p --output-format json|stream-json` and
 * `agy usage --json`).
 */
import { swallow } from "../../../../../plugin/shared/errors.ts";
import {
  failed,
  ok,
  type Outcome,
} from "../../../../../plugin/shared/outcome.ts";
import { parseMs } from "../../../../../plugin/shared/time.ts";
import type {
  HarnessUsage,
  NotSupplied,
  PermissionRequestScanner,
  StopClass,
} from "../../../../../plugin/shared/agent-harness/port.ts";

type JsonObject = Record<string, unknown>;

/** Terminal status strings documented for `agy -p --output-format json|stream-json`. */
export type AntigravityStatus =
  | "SUCCESS"
  | "ERROR"
  | "CANCELED"
  | "INTERRUPTED"
  | "INVALID"
  | "WAITING"
  | "RUNNING";

const KNOWN_STATUSES = new Set<AntigravityStatus>([
  "SUCCESS",
  "ERROR",
  "CANCELED",
  "INTERRUPTED",
  "INVALID",
  "WAITING",
  "RUNNING",
]);

/** Parsed token counts reported by `agy`, leaving unavailable quantities null. */
export interface AntigravityTokenCounts {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly thinkingTokens: number | null;
  readonly cacheReadTokens: number | null;
  readonly totalTokens: number | null;
}

/** Parsed terminal result envelope from `agy -p --output-format json` or `stream-json`. */
export interface ParsedAntigravityOutput {
  readonly conversationId: string;
  readonly status: AntigravityStatus;
  readonly response: string;
  readonly error: string | null;
  readonly structuredOutput: unknown;
  readonly model: string | null;
  readonly durationSeconds: number | null;
  readonly numTurns: number | null;
  readonly usage: AntigravityTokenCounts | null;
  readonly usageSource: "agy-json-envelope" | "agy-stream-json-result";
}

/** One quota bucket parsed from `agy usage --json`, with unavailable fields kept null. */
export interface AntigravityQuotaBucket {
  readonly group: string;
  readonly limit: string;
  readonly remainingPercent: number | null;
  readonly resetsAt: string | null;
}

/** Account quota snapshot read from `agy usage --json`. */
export interface AntigravityQuotaReading {
  readonly source: "agy-usage-json";
  readonly plan: string | null;
  readonly buckets: readonly AntigravityQuotaBucket[];
}

const RAW_OAUTH_PATTERNS: readonly RegExp[] = [
  /(?<![A-Za-z0-9._-])ya29\.[A-Za-z0-9._-]{8,}(?![A-Za-z0-9._-])/g,
  /(?<![A-Za-z0-9._-])1\/\/[A-Za-z0-9._-]{8,}(?![A-Za-z0-9._-])/g,
  /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}(?![A-Za-z0-9_-])/g,
  /\bBearer\s+(?!\[redacted-[a-z-]+\])[A-Za-z0-9._~+/=-]{8,}(?![A-Za-z0-9._~+/=-])/gi,
  /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}(?![A-Za-z0-9_-])/g,
  /(\\?"(?:access_token|refresh_token|id_token|client_secret|oauth_token)\\?"\s*:\s*\\?")(?!\[redacted-[a-z-]+\]\\?")[^"\\]+(\\?")/gi,
  /\b((?:access_token|refresh_token|id_token|client_secret|oauth_token)\s*=\s*)(?:"(?!\[redacted-[a-z-]+\]")[^"]*"|'(?!\[redacted-[a-z-]+\]')[^']*'|(?!\[redacted-[a-z-]+\])[^\s"'`,;}\]]+)/gi,
];

/** Whether `text` appears to contain a raw OAuth token, JWT, API key, or bearer credential. */
export function containsRawOAuthSecret(text: string): boolean {
  return RAW_OAUTH_PATTERNS.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  });
}

/** Scrub any raw OAuth tokens, JWTs, API keys, or credential assignments from diagnostic text. */
export function redactAntigravitySecrets(text: string): string {
  let clean = text;
  clean = clean.replace(
    /(?<![A-Za-z0-9._-])ya29\.[A-Za-z0-9._-]{8,}(?![A-Za-z0-9._-])/g,
    "[redacted-oauth]",
  );
  clean = clean.replace(
    /(?<![A-Za-z0-9._-])1\/\/[A-Za-z0-9._-]{8,}(?![A-Za-z0-9._-])/g,
    "[redacted-oauth]",
  );
  clean = clean.replace(
    /(?<![A-Za-z0-9_-])AIza[0-9A-Za-z_-]{20,}(?![A-Za-z0-9_-])/g,
    "[redacted-api-key]",
  );
  clean = clean.replace(
    /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}(?![A-Za-z0-9._~+/=-])/gi,
    "Bearer [redacted-oauth]",
  );
  clean = clean.replace(
    /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}(?![A-Za-z0-9_-])/g,
    "[redacted-jwt]",
  );
  clean = clean.replace(
    /(\\?"(?:access_token|refresh_token|id_token|client_secret|oauth_token)\\?"\s*:\s*\\?")[^"\\]+(\\?")/gi,
    "$1[redacted-oauth]$2",
  );
  clean = clean.replace(
    /\b((?:access_token|refresh_token|id_token|client_secret|oauth_token)\s*=\s*)(?:"(?!\[redacted-[a-z-]+\]")[^"]*"|'(?!\[redacted-[a-z-]+\]')[^']*'|(?!\[redacted-[a-z-]+\])[^\s"'`,;}\]]+)/gi,
    "$1[redacted-oauth]",
  );
  return clean;
}

function asObject(value: unknown): JsonObject | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonObject)
    : null;
}

function nonNegInt(value: unknown): number | null {
  return typeof value === "number" &&
    Number.isInteger(value) &&
    Number.isFinite(value) &&
    value >= 0
    ? value
    : null;
}

function nonNegNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function parseUsageObject(value: unknown): AntigravityTokenCounts | null {
  const usage = asObject(value);
  if (usage === null) return null;
  const inputTokens = nonNegInt(usage.input_tokens);
  const outputTokens = nonNegInt(usage.output_tokens);
  if (inputTokens === null || outputTokens === null) return null;
  const thinkingTokens =
    usage.thinking_tokens === undefined
      ? null
      : nonNegInt(usage.thinking_tokens);
  if (usage.thinking_tokens !== undefined && thinkingTokens === null)
    return null;
  const cacheReadTokens =
    usage.cache_read_tokens === undefined
      ? null
      : nonNegInt(usage.cache_read_tokens);
  if (usage.cache_read_tokens !== undefined && cacheReadTokens === null)
    return null;
  const totalTokens =
    usage.total_tokens === undefined ? null : nonNegInt(usage.total_tokens);
  if (usage.total_tokens !== undefined && totalTokens === null) return null;
  return {
    inputTokens,
    outputTokens,
    thinkingTokens,
    cacheReadTokens,
    totalTokens,
  };
}

function parseEnvelopeFields(
  raw: JsonObject,
  model: string | null,
  usageSource: ParsedAntigravityOutput["usageSource"],
): Outcome<ParsedAntigravityOutput, string> {
  if (
    typeof raw.status !== "string" ||
    !KNOWN_STATUSES.has(raw.status as AntigravityStatus)
  )
    return failed(
      "malformed-output",
      "Antigravity output carries no recognized terminal status",
    );
  const conversationId =
    typeof raw.conversation_id === "string" ? raw.conversation_id : "";
  const response = typeof raw.response === "string" ? raw.response : "";
  const error =
    typeof raw.error === "string" && raw.error !== ""
      ? redactAntigravitySecrets(raw.error)
      : null;
  const usage = raw.usage === undefined ? null : parseUsageObject(raw.usage);
  if (raw.usage !== undefined && usage === null)
    return failed(
      "malformed-output",
      "Antigravity output carries unreadable usage counts",
    );
  return ok({
    conversationId,
    status: raw.status as AntigravityStatus,
    response,
    error,
    structuredOutput: raw.structured_output,
    model,
    durationSeconds: nonNegNumber(raw.duration_seconds),
    numTurns: nonNegInt(raw.num_turns),
    usage,
    usageSource,
  });
}

type ParsedJsonLine =
  | { readonly kind: "ok"; readonly value: JsonObject }
  | { readonly kind: "invalid"; readonly cause?: unknown }
  | { readonly kind: "non-json" };

function tryParseJsonLine(line: string): ParsedJsonLine {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return { kind: "non-json" };
  try {
    const parsed = asObject(JSON.parse(trimmed));
    return parsed !== null
      ? { kind: "ok", value: parsed }
      : { kind: "invalid" };
  } catch (error) {
    swallow(error, "Antigravity JSON line could not be parsed");
    return { kind: "invalid", cause: error };
  }
}

function parseWholeDocumentObject(text: string): ParsedJsonLine {
  if (!text.startsWith("{") || !text.endsWith("}")) return { kind: "non-json" };
  try {
    const parsed = asObject(JSON.parse(text));
    return parsed !== null
      ? { kind: "ok", value: parsed }
      : { kind: "invalid" };
  } catch (error) {
    swallow(
      error,
      "Antigravity JSON document could not be parsed as one object",
    );
    return { kind: "invalid", cause: error };
  }
}

function envelopeFromSingleObject(
  single: JsonObject,
): Outcome<ParsedAntigravityOutput, string> {
  if (single.event === "result") {
    const inner = asObject(single.result);
    return inner === null
      ? failed("malformed-output", "Antigravity result event has no payload")
      : parseEnvelopeFields(inner, null, "agy-stream-json-result");
  }
  return parseEnvelopeFields(single, null, "agy-json-envelope");
}

/**
 * Parse the terminal result envelope from `agy -p --output-format json`
 * (single-line or pretty-printed) or `agy -p --output-format stream-json`
 * stdout (tolerating non-JSON diagnostic lines only outside JSON objects, and
 * failing closed on malformed JSON or missing terminal envelopes).
 */
export function parseAntigravityOutput(
  output: string,
): Outcome<ParsedAntigravityOutput, string> {
  const trimmed = output.trim();
  if (trimmed === "")
    return failed("incomplete-output", "Antigravity produced no output");
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const whole = parseWholeDocumentObject(trimmed);
    if (whole.kind === "ok") return envelopeFromSingleObject(whole.value);
    if (!trimmed.includes("\n"))
      return failed(
        "malformed-output",
        "Antigravity JSON output could not be parsed",
        whole.kind === "invalid" ? whole.cause : undefined,
      );
  }
  return parseMultilineOutput(output);
}

interface StreamAccum {
  streamModel: string | null;
  streamError: string | null;
  lastEnvelope: {
    obj: JsonObject;
    source: ParsedAntigravityOutput["usageSource"];
  } | null;
}

function streamErrorMessage(parsed: JsonObject): string | null {
  if (typeof parsed.error === "string" && parsed.error.trim() !== "")
    return redactAntigravitySecrets(parsed.error.trim());
  const errObj = asObject(parsed.error);
  if (typeof errObj?.message === "string" && errObj.message.trim() !== "")
    return redactAntigravitySecrets(errObj.message.trim());
  return null;
}

function applyStreamObject(
  parsed: JsonObject,
  acc: StreamAccum,
): string | null {
  if (parsed.event === "init") {
    const init = asObject(parsed.init);
    if (typeof init?.model === "string" && init.model !== "")
      acc.streamModel = init.model;
    return null;
  }
  if (parsed.event === "error") {
    const msg = streamErrorMessage(parsed);
    if (msg !== null) acc.streamError = msg;
    return null;
  }
  if (parsed.event === "result") {
    const inner = asObject(parsed.result);
    if (inner === null) return "Antigravity stream result event has no payload";
    acc.lastEnvelope = { obj: inner, source: "agy-stream-json-result" };
    return null;
  }
  if (typeof parsed.status === "string")
    acc.lastEnvelope = { obj: parsed, source: "agy-json-envelope" };
  return null;
}

interface BraceState {
  depth: number;
  inString: boolean;
  escaped: boolean;
}

function advanceBraceState(state: BraceState, text: string): void {
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (state.inString) {
      if (state.escaped) state.escaped = false;
      else if (ch === "\\") state.escaped = true;
      else if (ch === '"') state.inString = false;
      continue;
    }
    if (ch === '"') state.inString = true;
    else if (ch === "{") state.depth += 1;
    else if (ch === "}" && state.depth > 0) state.depth -= 1;
  }
}

interface OutputSegments {
  readonly jsonBlocks: readonly string[];
  readonly diagnostics: string;
}

/** Split combined pass output into balanced JSON object blocks (single-line or pretty-printed) and outside diagnostic lines. */
function splitOutputSegments(output: string): OutputSegments {
  const jsonBlocks: string[] = [];
  const diagLines: string[] = [];
  let collecting: string[] | null = null;
  const brace: BraceState = { depth: 0, inString: false, escaped: false };
  for (const rawLine of output.split("\n")) {
    if (collecting === null) {
      if (!rawLine.trimStart().startsWith("{")) {
        diagLines.push(rawLine);
        continue;
      }
      collecting = [rawLine];
      brace.depth = 0;
      brace.inString = false;
      brace.escaped = false;
    } else {
      collecting.push(rawLine);
    }
    advanceBraceState(brace, rawLine);
    if (brace.depth === 0 && !brace.inString) {
      jsonBlocks.push(collecting.join("\n"));
      collecting = null;
    }
  }
  if (collecting !== null) jsonBlocks.push(collecting.join("\n"));
  return { jsonBlocks, diagnostics: diagLines.join("\n").trim() };
}

function parseMultilineOutput(
  output: string,
): Outcome<ParsedAntigravityOutput, string> {
  const acc: StreamAccum = {
    streamModel: null,
    streamError: null,
    lastEnvelope: null,
  };
  const { jsonBlocks } = splitOutputSegments(output);
  for (const block of jsonBlocks) {
    const parsed = tryParseJsonLine(block);
    if (parsed.kind === "non-json") continue;
    if (parsed.kind === "invalid")
      return failed(
        "malformed-output",
        "Antigravity output contains malformed JSON",
        parsed.cause,
      );
    const problem = applyStreamObject(parsed.value, acc);
    if (problem !== null) return failed("malformed-output", problem);
  }
  if (acc.lastEnvelope === null) {
    if (acc.streamError !== null)
      return ok({
        conversationId: "",
        status: "ERROR",
        response: "",
        error: acc.streamError,
        model: acc.streamModel,
        durationSeconds: null,
        numTurns: null,
        structuredOutput: null,
        usage: null,
        usageSource: "agy-stream-json-result",
      });
    return failed(
      "incomplete-output",
      "Antigravity output ended without a terminal result envelope",
    );
  }
  const fields = parseEnvelopeFields(
    acc.lastEnvelope.obj,
    acc.streamModel,
    acc.lastEnvelope.source,
  );
  if (!fields.ok || acc.streamError === null) return fields;
  return ok({
    ...fields.value,
    status: fields.value.status === "SUCCESS" ? "ERROR" : fields.value.status,
    error: fields.value.error ?? acc.streamError,
  });
}

/** Extract token usage from a completed Antigravity JSON/stream-json pass; leave cost and unavailable breakdowns unknown. */
export function antigravityUsage(
  output: string,
): Outcome<HarnessUsage, NotSupplied> {
  const parsed = parseAntigravityOutput(output);
  if (!parsed.ok)
    return failed("not-supplied", parsed.failure.reason, parsed.failure.cause);
  if (parsed.value.status !== "SUCCESS" || parsed.value.usage === null)
    return failed(
      "not-supplied",
      `Antigravity pass ended with status ${parsed.value.status} and no usable token counts`,
    );
  const { inputTokens, outputTokens } = parsed.value.usage;
  // Leave `costUsd` null and `tokens` omitted when cache-write counts are
  // unavailable from `agy` so unavailable quantities stay unknown rather than 0.
  return ok({
    inputTokens,
    outputTokens,
    model: parsed.value.model,
    costUsd: null,
  });
}

const PERMISSION_PATTERNS: readonly RegExp[] = [
  /tool action\s+([^\s]+)\s+requires approval/i,
  /permission denied(?:\s+for|\s*:)?\s*([^\n.;,]{1,80})/i,
  /blocked by deny rule(?:\s*:)?\s*([^\n.;,]{1,80})/i,
  /soft-denied(?:\s+in headless mode)?/i,
  /requires approval(?:\s+and was soft-denied)?/i,
  /not allowed by permissions/i,
];

/** Identify a headless permission refusal in `output`, returning a scrubbed tool name or generic label. */
function permissionRefusalIn(output: string): string | null {
  const safe = redactAntigravitySecrets(output);
  for (const pattern of PERMISSION_PATTERNS) {
    const match = pattern.exec(safe);
    if (match === null) continue;
    const named = match[1]?.trim();
    return named && named !== "" ? named : "an Antigravity tool";
  }
  return null;
}

const SCAN_BUFFER_MAX = 4096;

/** Extract only structured error text from a JSON line, ignoring assistant response payloads. */
function jsonLineErrorText(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  const parsed = tryParseJsonLine(trimmed);
  if (parsed.kind !== "ok") return "";
  const obj = parsed.value;
  if (typeof obj.error === "string") return obj.error;
  if (obj.event === "result") {
    const inner = asObject(obj.result);
    return typeof inner?.error === "string" ? inner.error : "";
  }
  if (obj.event === "error") {
    const err = asObject(obj.error);
    return typeof err?.message === "string" ? err.message : "";
  }
  return "";
}

/** Extract non-JSON diagnostic lines outside balanced JSON object blocks. */
function diagnosticLinesOutsideJson(output: string): string {
  return splitOutputSegments(output).diagnostics;
}

const JSON_LINE_CAPTURE_MAX = 65_536;

/**
 * Bounded incremental scanner for Antigravity headless permission refusals.
 * Tracks per-line JSON mode and multi-line pretty-printed JSON brace depth so
 * >4 KiB single-line JSON envelopes and pretty-printed JSON `"response"` bodies
 * never fall into raw diagnostic scanning.
 */
export function antigravityPermissionRequestScanner(): PermissionRequestScanner {
  let found: string | null = null;
  let lineMode: "unknown" | "json" | "text" = "unknown";
  let textBuf = "";
  let jsonBuf = "";
  let jsonOverflow = false;
  const brace: BraceState = { depth: 0, inString: false, escaped: false };

  const inspectCompleteJson = (): void => {
    if (!jsonOverflow && jsonBuf !== "") {
      const errText = jsonLineErrorText(jsonBuf);
      if (errText !== null && errText !== "") {
        const hit = permissionRefusalIn(errText);
        if (hit !== null) found = hit;
      }
    }
    jsonBuf = "";
    jsonOverflow = false;
    lineMode = "unknown";
  };

  const feedJsonPart = (part: string, _endsLine: boolean): void => {
    if (jsonBuf.length + part.length <= JSON_LINE_CAPTURE_MAX) jsonBuf += part;
    else jsonOverflow = true;
    advanceBraceState(brace, part);
    if (brace.depth === 0 && !brace.inString) inspectCompleteJson();
  };

  const feedTextPart = (part: string, endsLine: boolean): void => {
    textBuf = (textBuf + part).slice(-SCAN_BUFFER_MAX);
    const hit = permissionRefusalIn(textBuf);
    if (hit !== null) found = hit;
    if (endsLine) {
      textBuf = "";
      lineMode = "unknown";
    }
  };

  const feedLinePart = (part: string, endsLine: boolean): void => {
    if (found !== null) return;
    if (brace.depth > 0 || lineMode === "json") {
      feedJsonPart(part, endsLine);
      return;
    }
    if (lineMode === "text") {
      feedTextPart(part, endsLine);
      return;
    }
    const combined = textBuf + part;
    const trimmed = combined.trimStart();
    if (trimmed === "") {
      textBuf = endsLine ? "" : combined.slice(-SCAN_BUFFER_MAX);
      return;
    }
    if (trimmed.startsWith("{")) {
      lineMode = "json";
      textBuf = "";
      brace.depth = 0;
      brace.inString = false;
      brace.escaped = false;
      feedJsonPart(trimmed, endsLine);
      return;
    }
    lineMode = "text";
    feedTextPart(part, endsLine);
  };

  return {
    write(piece: string) {
      if (found !== null || piece === "") return;
      const parts = piece.split("\n");
      for (let i = 0; i < parts.length - 1; i += 1)
        feedLinePart(parts[i] ?? "", true);
      feedLinePart(parts[parts.length - 1] ?? "", false);
    },
    request() {
      return found;
    },
  };
}

const AUTH_RE =
  /\b(?:authentication required|not signed in|sign[- ]?in (?:required|expired)|re-authenticate|token expired|unauthenticated|401\b|invalid credentials|login required|please run agy login)\b/i;
const ENTITLEMENT_RE =
  /\b(?:out of prepaid ai credits|spending limit reached|pay-as-you-go usage not enabled|plan does not cover|payment issue|not enabled for your account|subscription (?:inactive|expired|required)|entitlement)\b/i;
const QUOTA_RATE_RE =
  /\b(?:429\b|resource_exhausted|quota exhausted|quota exceeded|rate limit(?:ed)?|too many requests|usage limit reached|limit reached)\b/i;
const TIMEOUT_CANCEL_RE =
  /\b(?:context deadline exceeded|timed? ?out|print[- ]?timeout|canceled|cancelled|interrupted)\b/i;

function classifyErrorText(text: string): StopClass {
  if (AUTH_RE.test(text)) return "auth";
  if (permissionRefusalIn(text) !== null) return "permission-required";
  if (ENTITLEMENT_RE.test(text)) return "too-costly";
  if (QUOTA_RATE_RE.test(text)) return "rate-limited";
  if (TIMEOUT_CANCEL_RE.test(text)) return "timeout";
  return "failure";
}

function classifyParsedStop(
  code: number,
  parsed: ParsedAntigravityOutput,
  diagnostics: string,
): StopClass {
  const { status, error } = parsed;
  if (error !== null && permissionRefusalIn(error) !== null)
    return "permission-required";
  if (status === "CANCELED" || status === "INTERRUPTED") return "timeout";
  if (status === "SUCCESS" && code === 0) return "ok";
  return classifyErrorText(`${error ?? ""}\n${diagnostics}`);
}

/**
 * Classify an Antigravity CLI pass exit and output into the closed `StopClass`
 * set, honoring headless soft-denied permissions on diagnostic lines or
 * structured errors even on exit 0 while ignoring prose inside JSON `response`
 * bodies, and failing closed on non-SUCCESS envelopes or malformed/empty JSON.
 */
export function antigravityStop(
  code: number | null,
  output: string,
): Outcome<StopClass, NotSupplied> {
  if (code === null) return ok("timeout");
  const diagnostics = diagnosticLinesOutsideJson(output);
  if (diagnostics !== "" && permissionRefusalIn(diagnostics) !== null)
    return ok("permission-required");
  const parsed = parseAntigravityOutput(output);
  if (!parsed.ok) {
    if (code === 0)
      return ok(
        diagnostics !== "" ? classifyErrorText(diagnostics) : "failure",
      );
    return ok(
      classifyErrorText([diagnostics, output].filter(Boolean).join("\n")),
    );
  }
  return ok(classifyParsedStop(code, parsed.value, diagnostics));
}

function parsePercent(entry: JsonObject): number | null {
  const fraction = nonNegNumber(entry.remaining_fraction);
  if (fraction !== null && fraction <= 1) return Math.round(fraction * 100);
  const pct = nonNegNumber(entry.remaining_percent);
  if (pct !== null && pct <= 100) return Math.round(pct);
  return null;
}

function parseIsoTime(value: unknown): string | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  return Number.isFinite(parseMs(value)) ? value : null;
}

function parseQuotaBucket(raw: unknown): AntigravityQuotaBucket | null {
  const entry = asObject(raw);
  if (entry === null) return null;
  const group =
    typeof entry.group === "string" && entry.group.trim() !== ""
      ? entry.group.trim()
      : typeof entry.model_group === "string" && entry.model_group.trim() !== ""
        ? entry.model_group.trim()
        : null;
  if (group === null) return null;
  const limit =
    typeof entry.limit === "string" && entry.limit.trim() !== ""
      ? entry.limit.trim()
      : "unknown";
  return {
    group,
    limit,
    remainingPercent: parsePercent(entry),
    resetsAt: parseIsoTime(entry.reset_time ?? entry.resets_at),
  };
}

/**
 * Parse `agy usage --json` output, recording known quota/reset values with
 * explicit source and leaving omitted/unavailable values null (never 0).
 */
export function parseAntigravityQuotaUsage(
  output: string,
): Outcome<AntigravityQuotaReading, string> {
  const trimmed = output.trim();
  if (trimmed === "")
    return failed(
      "incomplete-output",
      "agy usage --json returned empty output",
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    swallow(error, "agy usage --json output did not parse as JSON");
    return failed(
      "malformed-output",
      "agy usage --json output could not be parsed as JSON",
      error,
    );
  }
  const obj = asObject(parsed);
  if (obj === null)
    return failed(
      "malformed-output",
      "agy usage --json did not return an object",
    );
  const list = Array.isArray(obj.quotas)
    ? obj.quotas
    : Array.isArray(obj.buckets)
      ? obj.buckets
      : null;
  if (list === null)
    return failed(
      "malformed-output",
      "agy usage --json carries no quotas array",
    );
  const buckets: AntigravityQuotaBucket[] = [];
  for (const item of list) {
    const bucket = parseQuotaBucket(item);
    if (bucket === null)
      return failed(
        "malformed-output",
        "agy usage --json contains a malformed quota bucket",
      );
    buckets.push(bucket);
  }
  const plan =
    typeof obj.plan === "string" && obj.plan.trim() !== ""
      ? obj.plan.trim()
      : null;
  return ok({ source: "agy-usage-json", plan, buckets });
}
