/**
 * Claude Code headless output: `--output-format stream-json` events, and the
 * single result object of `--output-format json`. The answer text is kept
 * apart from completion: only a terminal result event completes a run.
 */
import { isMapping } from "../shared/config-layers.ts";
import { swallow } from "../shared/errors.ts";
import type { PassUsage } from "../shared/outbound/provider-cost.ts";

export interface ClaudeJsonParsed {
  /** The answer: the terminal result's text, else the last main-conversation assistant text. */
  result: string;
  /** Whether the newest turn ended with a terminal result event. */
  completed: boolean;
  /** The terminal event's own text, without the assistant fallback. */
  resultText: string | null;
  isError: boolean;
  subtype: string | null;
  terminalReason: string | null;
  numTurns: number | null;
  usage: PassUsage | null;
  errors: string[];
}

const STREAM_TYPES: ReadonlySet<string> = new Set([
  "system",
  "assistant",
  "user",
  "result",
  "stream_event",
  "rate_limit_event",
]);
const STREAM_START =
  /^\{\s*"type"\s*:\s*"(?:system|assistant|user|result|stream_event|rate_limit_event)"/;
/** Events carrying tool payloads or partial deltas, which no reader needs. */
const DROPPED_LINE = /^\s*\{\s*"type"\s*:\s*"(?:user|stream_event)"/;

/**
 * Whether a stream-json line is worth retaining. Tool results and deltas are
 * discarded as they arrive, so they neither fill the output buffer nor reach
 * an outbox.
 */
export function keepClaudeStreamLine(line: string): boolean {
  return !DROPPED_LINE.test(line);
}

function nonNegNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseClaudeUsage(
  raw: Record<string, unknown>,
  costUsd: number | null,
): PassUsage | null {
  if (!isMapping(raw.usage)) return null;
  const input = nonNegNumber(raw.usage.input_tokens);
  const output = nonNegNumber(raw.usage.output_tokens);
  if (input === null || output === null) return null;
  const cacheWrite = nonNegNumber(raw.usage.cache_creation_input_tokens);
  const cacheRead = nonNegNumber(raw.usage.cache_read_input_tokens);
  const tokenSplit =
    cacheWrite !== null && cacheRead !== null
      ? { tokens: { input, cacheWrite, cacheRead, output } }
      : {};
  return {
    inputTokens: input + (cacheWrite ?? 0) + (cacheRead ?? 0),
    outputTokens: output,
    model: stringOrNull(raw.model),
    costUsd,
    ...tokenSplit,
  };
}

/** The text blocks of one `assistant` event, or `""`. */
function assistantText(message: Record<string, unknown> | null): string {
  if (message === null || !Array.isArray(message.content)) return "";
  const parts: string[] = [];
  for (const block of message.content) {
    if (!isMapping(block) || block.type !== "text") continue;
    if (typeof block.text === "string" && block.text.trim() !== "")
      parts.push(block.text);
  }
  return parts.join("");
}

interface StreamState {
  result: Record<string, unknown> | null;
  /** Whether a newer turn began after `result`. */
  stale: boolean;
  text: string | null;
  textId: string | null;
  textAfterResult: boolean;
}

/**
 * Fold one main-conversation assistant event. A reply arrives as one event per
 * content block, sharing `message.id`; a forwarded subagent event carries
 * `parent_tool_use_id` and is not the worker's own answer.
 */
function foldAssistant(
  state: StreamState,
  event: Record<string, unknown>,
): void {
  if (typeof event.parent_tool_use_id === "string") return;
  if (state.result !== null) state.stale = true;
  const message = isMapping(event.message) ? event.message : null;
  const text = assistantText(message);
  if (text === "") return;
  const id = stringOrNull(message?.id);
  state.text =
    id !== null && id === state.textId ? `${state.text}\n\n${text}` : text;
  state.textId = id;
  state.textAfterResult = state.stale;
}

function isResultEvent(event: Record<string, unknown>): boolean {
  return (
    typeof event.subtype === "string" ||
    typeof event.is_error === "boolean" ||
    typeof event.result === "string"
  );
}

function completedResult(
  event: Record<string, unknown>,
  fallback: string | null,
): ClaudeJsonParsed {
  const resultText = stringOrNull(event.result) || null;
  return {
    result: resultText ?? fallback ?? "",
    completed: true,
    resultText,
    isError: event.is_error === true,
    subtype: stringOrNull(event.subtype),
    terminalReason: stringOrNull(event.terminal_reason),
    numTurns: nonNegNumber(event.num_turns),
    usage: parseClaudeUsage(event, nonNegNumber(event.total_cost_usd)),
    errors: Array.isArray(event.errors)
      ? event.errors.filter(
          (error): error is string => typeof error === "string" && error !== "",
        )
      : [],
  };
}

function interrupted(
  answer: string,
  earlier: ClaudeJsonParsed | null,
): ClaudeJsonParsed {
  return {
    result: answer,
    completed: false,
    resultText: null,
    isError: false,
    subtype: null,
    terminalReason: null,
    numTurns: earlier?.numTurns ?? null,
    usage: earlier?.usage ?? null,
    errors: [],
  };
}

function foldEvent(state: StreamState, event: Record<string, unknown>): void {
  if (event.type === "assistant") foldAssistant(state, event);
  else if (event.type === "result" && isResultEvent(event)) {
    state.result = event;
    state.stale = false;
    state.textAfterResult = false;
  }
}

function parseStream(
  events: readonly Record<string, unknown>[],
): ClaudeJsonParsed {
  const state: StreamState = {
    result: null,
    stale: false,
    text: null,
    textId: null,
    textAfterResult: false,
  };
  for (const event of events) foldEvent(state, event);
  if (state.result === null) return interrupted(state.text ?? "", null);
  const last = completedResult(state.result, state.text);
  if (!state.stale) return last;
  const newer = state.textAfterResult ? state.text : null;
  return interrupted(newer ?? last.result, last);
}

/** An untyped `--output-format json` result, recognized by its envelope. */
function isLegacyResult(value: Record<string, unknown>): boolean {
  return (
    value.type === undefined &&
    (isResultEvent(value) ||
      typeof value.terminal_reason === "string" ||
      Array.isArray(value.errors))
  );
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isMapping(parsed) ? parsed : null;
  } catch (error) {
    swallow(error, "stdout line did not parse as Claude JSON");
    return null;
  }
}

function opensObject(line: string): boolean {
  return line.trimStart().startsWith("{");
}

/**
 * A stream has one event a line; a legacy result may be one object over
 * several. `torn` marks an object that could not be read.
 */
function parseEvents(text: string): {
  events: Record<string, unknown>[];
  torn: boolean;
} {
  const lines = text.split("\n");
  if (lines[0]?.trim() === "{") {
    const whole = parseJsonLine(text);
    return { events: whole === null ? [] : [whole], torn: whole === null };
  }
  const objects = lines.filter(opensObject);
  const events = objects.flatMap((line) => {
    const event = parseJsonLine(line);
    return event === null ? [] : [event];
  });
  return { events, torn: events.length < objects.length };
}

/**
 * Parse Claude Code `json` or `stream-json` stdout into the answer,
 * completion, error flag, turns, usage and errors. Null means stdout is not
 * Claude JSON, so a caller may read it as plain text. A recognized stream with
 * no answer yields an empty `result`, and so does stdout holding only an
 * unreadable object: a cut-off event may carry a tool payload.
 */
export function parseClaudeJsonOutput(stdout: string): ClaudeJsonParsed | null {
  const trimmed = stdout.trim();
  const { events, torn } = parseEvents(trimmed);
  const [first] = events;
  if (events.length === 1 && first !== undefined && isLegacyResult(first))
    return completedResult(first, null);
  const streamed =
    STREAM_START.test(trimmed) ||
    events.some((event) => STREAM_TYPES.has(String(event.type)));
  if (streamed) return parseStream(events);
  return torn ? interrupted("", null) : null;
}

/** The failure detail a Claude result reports, preferring its `errors` list. */
export function claudeFailureDetail(
  parsed: ClaudeJsonParsed | null,
): string | null {
  if (parsed?.isError !== true) return null;
  const errors = parsed.errors.join("; ");
  return errors !== ""
    ? errors
    : (parsed.resultText ?? parsed.subtype ?? "error");
}
