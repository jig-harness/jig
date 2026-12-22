// Scope: reading `agy -p` JSON and stream-json output: the terminal envelope,
// structured stream error events, token usage, and quota reset instants.
export type UsageSource = "agy-json-envelope" | "agy-stream-json-result";

export interface RecordedUsage {
  readonly source: UsageSource;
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

export type ParsedEnvelopeResult =
  | {
      readonly ok: true;
      readonly value: Record<string, unknown>;
      readonly source: UsageSource;
    }
  | { readonly ok: false; readonly problem: string };

type JsonObjectResult =
  | { readonly ok: true; readonly value: Record<string, unknown> }
  | { readonly ok: false; readonly problem: string };

const ISO_TS_RE = /\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)\b/;

export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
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

function streamErrorMessage(obj: Record<string, unknown>): string | null {
  if (typeof obj.error === "string" && obj.error.trim() !== "")
    return obj.error.trim();
  if (
    isPlainRecord(obj.error) &&
    typeof obj.error.message === "string" &&
    obj.error.message.trim() !== ""
  )
    return obj.error.message.trim();
  return null;
}

interface StreamAccum {
  last: {
    readonly value: Record<string, unknown>;
    readonly source: UsageSource;
  } | null;
  streamError: string | null;
}

function applyStreamObject(
  obj: Record<string, unknown>,
  acc: StreamAccum,
): string | null {
  if (obj.event === "error") {
    const message = streamErrorMessage(obj);
    if (message !== null)
      acc.streamError =
        acc.streamError === null ? message : `${acc.streamError} | ${message}`;
    return null;
  }
  if (obj.event === "result") {
    if (!isPlainRecord(obj.result))
      return "stream-json result event has no object payload";
    acc.last = { value: obj.result, source: "agy-stream-json-result" };
    return null;
  }
  if (typeof obj.status === "string")
    acc.last = { value: obj, source: "agy-json-envelope" };
  return null;
}

function withStreamError(acc: StreamAccum): ParsedEnvelopeResult {
  if (acc.last === null) {
    if (acc.streamError === null)
      return { ok: false, problem: "no terminal JSON result envelope" };
    return {
      ok: true,
      value: { status: "ERROR", error: acc.streamError },
      source: "agy-stream-json-result",
    };
  }
  if (acc.streamError === null)
    return { ok: true, value: acc.last.value, source: acc.last.source };
  const own =
    typeof acc.last.value.error === "string" ? acc.last.value.error : "";
  return {
    ok: true,
    value: {
      ...acc.last.value,
      status:
        acc.last.value.status === "SUCCESS" ? "ERROR" : acc.last.value.status,
      error: own === "" ? acc.streamError : `${own} | ${acc.streamError}`,
    },
    source: acc.last.source,
  };
}

function fromSingleObject(obj: Record<string, unknown>): ParsedEnvelopeResult {
  if (obj.event === "error") {
    const message = streamErrorMessage(obj);
    return message === null
      ? { ok: false, problem: "stream error event has no message" }
      : {
          ok: true,
          value: { status: "ERROR", error: message },
          source: "agy-stream-json-result",
        };
  }
  return typeof obj.status === "string"
    ? { ok: true, value: obj, source: "agy-json-envelope" }
    : { ok: false, problem: "JSON object missing status" };
}

function parseNdjsonEnvelope(trimmed: string): ParsedEnvelopeResult {
  const acc: StreamAccum = { last: null, streamError: null };
  for (const rawLine of trimmed.split("\n")) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    const parsed = parseJsonObject(line);
    if (!parsed.ok) return parsed;
    const problem = applyStreamObject(parsed.value, acc);
    if (problem !== null) return { ok: false, problem };
  }
  return withStreamError(acc);
}

/** Parse a single-line/pretty-printed JSON envelope or NDJSON stream-json result, failing closed on malformed JSON. */
export function parseOutputEnvelope(stdout: string): ParsedEnvelopeResult {
  const trimmed = stdout.trim();
  if (trimmed === "") return { ok: false, problem: "empty stdout" };
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const whole = parseJsonObject(trimmed);
    if (whole.ok) return fromSingleObject(whole.value);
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

/** Token usage from a completed `SUCCESS` envelope; leave unavailable counts null. */
export function extractUsage(
  raw: Record<string, unknown>,
  source: UsageSource,
): RecordedUsage | null {
  const usage = isPlainRecord(raw.usage) ? raw.usage : null;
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

export function extractQuotaReset(text: string): RecordedQuotaReset | null {
  const found = ISO_TS_RE.exec(text);
  return found?.[1] === undefined
    ? null
    : { resetsAt: found[1], source: "cli-error-output" };
}

/** Non-JSON diagnostic lines outside any JSON object. */
export function nonJsonStdout(stdout: string): string {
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
