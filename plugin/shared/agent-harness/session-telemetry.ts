/**
 * The `telemetry` readers of Claude Code, Codex and OpenCode (`port.ts`):
 * what one session file says its requests used in a window, by model and by
 * what each token bills as (`token-anatomy.ts`), and the newest quota
 * reading it records.
 *
 * - **Claude Code** writes an `assistant` record per content block, each
 *   carrying its request's `message.usage`; a request is counted once, by
 *   its message id, at its last record, when its `timestamp` falls in the
 *   window. Its `input_tokens` is the uncached input, beside
 *   `cache_creation_input_tokens` and `cache_read_input_tokens`; its
 *   `output_tokens` includes the thinking it reports in
 *   `output_tokens_details.thinking_tokens`. It records no quota reading.
 * - **Codex** writes `token_count` events whose `total_token_usage` is the
 *   session's running total: the tokens one event adds are the difference
 *   from the event before, counted when its `timestamp` falls in the window,
 *   under the model the last `turn_context` named. Its `input_tokens`
 *   includes the cached and cache-written input, and its `output_tokens` the
 *   reasoning (`reasoning_output_tokens`). The event's `rate_limits` is the
 *   account's quota as the program last saw it.
 * - **OpenCode** prints a `step_finish` event per request, whose `tokens`
 *   already split input, cache reads and writes, output and reasoning. Its
 *   events carry no time this reader reads, so every step is counted.
 *
 * Each reader keeps counts only: a line's text is parsed and dropped, and a
 * string reaches the result only through `modelLabel` or the plan shape.
 */
import { attempt } from "../outcome.ts";
import { isoFromMs, parseMs } from "../time.ts";
import type { QuotaReading, SessionTelemetry } from "./port.ts";
import {
  addToModel,
  modelLabel,
  type TokenAnatomy,
  tokenCount,
} from "./token-anatomy.ts";

type Line = Record<string, unknown>;
type Window = { sinceMs: number; untilMs: number };

/** A plan name as a program writes one (`pro`, `plus`). */
const PLAN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;

function mapping(value: unknown): Line | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Line)
    : null;
}

function parsed(text: string): Line | null {
  // A torn line where the program was still writing has nothing to count.
  const value = attempt("torn", "not JSON", () => JSON.parse(text));
  return value.ok ? mapping(value.value) : null;
}

/** A record's time in epoch milliseconds; `NaN` when it has none that parses. */
function timeOf(record: Line): number {
  return typeof record.timestamp === "string"
    ? parseMs(record.timestamp)
    : Number.NaN;
}

function inWindow(ms: number, window: Window): boolean {
  return Number.isFinite(ms) && ms >= window.sinceMs && ms < window.untilMs;
}

function result(
  byModel: Map<string, TokenAnatomy>,
  requests: number,
  quota: QuotaReading | null,
): SessionTelemetry {
  return { byModel: Object.fromEntries(byModel), requests, quota };
}

/** A Claude Code request's anatomy, from its `message.usage`. */
function claudeAnatomy(usage: Line): TokenAnatomy {
  const output = tokenCount(usage.output_tokens);
  const thinking = Math.min(
    output,
    tokenCount(mapping(usage.output_tokens_details)?.thinking_tokens),
  );
  return {
    uncached: tokenCount(usage.input_tokens),
    cacheWrite: tokenCount(usage.cache_creation_input_tokens),
    cacheRead: tokenCount(usage.cache_read_input_tokens),
    output: output - thinking,
    reasoning: thinking,
  };
}

/** The key a Claude Code request is counted once under: its message id, else its request id, else the record's own. */
function claudeKey(record: Line, message: Line): string | null {
  for (const key of [message.id, record.requestId, record.uuid])
    if (typeof key === "string") return key;
  return null;
}

/** Reads one Claude Code transcript's requests in `window`. */
export function claudeCodeTelemetryReader(window: Window) {
  const requests = new Map<string, { model: string; anatomy: TokenAnatomy }>();
  return {
    line(text: string): void {
      // Only an assistant record carries usage; the rest are not parsed.
      if (!text.includes('"assistant"') || !text.includes('"usage"')) return;
      const record = parsed(text);
      if (record === null || record.type !== "assistant") return;
      const message = mapping(record.message);
      const usage = mapping(message?.usage);
      if (message === null || usage === null) return;
      if (typeof message.model === "string" && message.model.startsWith("<"))
        return;
      if (!inWindow(timeOf(record), window)) return;
      const key = claudeKey(record, message);
      if (key === null) return;
      requests.set(key, {
        model: modelLabel(message.model),
        anatomy: claudeAnatomy(usage),
      });
    },
    result(): SessionTelemetry {
      const byModel = new Map<string, TokenAnatomy>();
      for (const { model, anatomy } of requests.values())
        addToModel(byModel, model, anatomy);
      return result(byModel, requests.size, null);
    },
  };
}

/** Codex's running total as raw counts. */
interface CodexTotal {
  input: number;
  cached: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
}

function codexTotal(total: Line): CodexTotal {
  return {
    input: tokenCount(total.input_tokens),
    cached: tokenCount(total.cached_input_tokens),
    cacheWrite: tokenCount(total.cache_write_input_tokens),
    output: tokenCount(total.output_tokens),
    reasoning: tokenCount(total.reasoning_output_tokens),
  };
}

/** What `now` adds to `before`; a total that went down started again, and all of it is new. */
function codexDelta(before: CodexTotal | null, now: CodexTotal): CodexTotal {
  if (before === null) return now;
  const keys = Object.keys(now) as (keyof CodexTotal)[];
  if (keys.some((k) => now[k] < before[k])) return now;
  return {
    input: now.input - before.input,
    cached: now.cached - before.cached,
    cacheWrite: now.cacheWrite - before.cacheWrite,
    output: now.output - before.output,
    reasoning: now.reasoning - before.reasoning,
  };
}

/** Codex's counts as an anatomy: cached and cache-written input taken out of the input, reasoning out of the output. */
function codexAnatomy(
  total: CodexTotal,
  outputIncludesReasoning = true,
): TokenAnatomy {
  const cacheRead = Math.min(total.cached, total.input);
  const cacheWrite = Math.min(total.cacheWrite, total.input - cacheRead);
  const reasoning = outputIncludesReasoning
    ? Math.min(total.reasoning, total.output)
    : total.reasoning;
  return {
    uncached: total.input - cacheRead - cacheWrite,
    cacheWrite,
    cacheRead,
    output: outputIncludesReasoning ? total.output - reasoning : total.output,
    reasoning,
  };
}

function percent(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(value, 1000)
    : null;
}

/** One window of Codex's `rate_limits`; `null` when it does not read. */
function codexWindow(name: string, value: unknown) {
  const window = mapping(value);
  const usedPercent = percent(window?.used_percent);
  if (window === null || usedPercent === null) return null;
  const minutes = window.window_minutes;
  const resets = window.resets_at;
  return {
    name,
    usedPercent,
    windowMinutes:
      typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0
        ? Math.round(minutes)
        : null,
    resetsAt:
      typeof resets === "number" && Number.isFinite(resets) && resets > 0
        ? isoFromMs(resets * 1000)
        : null,
  };
}

/** Codex's `rate_limits` at `atMs` as a quota reading; `null` when it carries no window. */
function codexQuota(value: unknown, atMs: number): QuotaReading | null {
  const limits = mapping(value);
  if (limits === null) return null;
  const windows = [
    codexWindow("primary", limits.primary),
    codexWindow("secondary", limits.secondary),
  ].filter((w) => w !== null);
  if (windows.length === 0) return null;
  const plan = limits.plan_type;
  return {
    observedAt: isoFromMs(atMs),
    plan: typeof plan === "string" && PLAN.test(plan) ? plan : null,
    windows,
  };
}

/** Reads one Codex rollout's requests in `window`, and its newest quota reading before the window's end. */
export function codexTelemetryReader(window: Window) {
  const byModel = new Map<string, TokenAnatomy>();
  let requests = 0;
  let model = modelLabel(null);
  let before: CodexTotal | null = null;
  let quota: QuotaReading | null = null;
  let quotaMs = Number.NEGATIVE_INFINITY;
  const tokenCountEvent = (record: Line, payload: Line) => {
    const at = timeOf(record);
    const info = mapping(payload.info);
    const total = mapping(info?.total_token_usage);
    if (total !== null) {
      const now = codexTotal(total);
      const delta = codexDelta(before, now);
      before = now;
      if (inWindow(at, window) && delta.input + delta.output > 0) {
        requests++;
        const includes = info?.last_usage_includes_reasoning !== false;
        addToModel(byModel, model, codexAnatomy(delta, includes));
      }
    }
    if (Number.isFinite(at) && at < window.untilMs && at >= quotaMs) {
      const reading = codexQuota(payload.rate_limits, at);
      if (reading !== null) {
        quota = reading;
        quotaMs = at;
      }
    }
  };
  return {
    line(text: string): void {
      const kind = text.includes('"token_count"')
        ? "count"
        : text.includes('"turn_context"')
          ? "turn"
          : text.includes('"session_meta"')
            ? "session"
            : null;
      if (kind === null) return;
      const record = parsed(text);
      const payload = mapping(record?.payload);
      if (record === null || payload === null) return;
      if (kind === "session" && record.type === "session_meta") before = null;
      if (kind === "turn" && record.type === "turn_context")
        model = modelLabel(payload.model);
      if (
        kind === "count" &&
        record.type === "event_msg" &&
        payload.type === "token_count"
      )
        tokenCountEvent(record, payload);
    },
    result(): SessionTelemetry {
      return result(byModel, requests, quota);
    },
  };
}

/** One OpenCode `step_finish` part's anatomy; `null` when its tokens do not read. */
function openCodeAnatomy(part: Line | null): TokenAnatomy | null {
  const tokens = mapping(part?.tokens);
  if (tokens === null) return null;
  const cache = mapping(tokens.cache);
  return {
    uncached: tokenCount(tokens.input),
    cacheWrite: tokenCount(cache?.write),
    cacheRead: tokenCount(cache?.read),
    output: tokenCount(tokens.output),
    reasoning: tokenCount(tokens.reasoning),
  };
}

/** Reads the events one OpenCode pass printed: every finished step, under the model it names. */
export function openCodeTelemetryReader(_window: Window) {
  const byModel = new Map<string, TokenAnatomy>();
  let requests = 0;
  return {
    line(text: string): void {
      if (!text.includes('"step_finish"')) return;
      const event = parsed(text.trim());
      if (event === null || event.type !== "step_finish") return;
      const part = mapping(event.part);
      const anatomy = openCodeAnatomy(part);
      if (anatomy === null) return;
      requests++;
      addToModel(byModel, modelLabel(part?.modelID ?? null), anatomy);
    },
    result(): SessionTelemetry {
      return result(byModel, requests, null);
    },
  };
}
