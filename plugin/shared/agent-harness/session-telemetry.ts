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
 *   reasoning (`reasoning_output_tokens`). A total that went down started
 *   again, as did the first one after a `session_meta` whose own request
 *   (`last_token_usage`) is the whole of it. The event's `rate_limits` is the
 *   account's quota as the program last saw it.
 * - **OpenCode** prints a `step_finish` event per request, whose `tokens`
 *   already split input, cache reads and writes, output and reasoning. Its
 *   events carry no time this reader reads, so every step is counted.
 *
 * Each reader keeps counts only: a line's text is parsed and dropped, and a
 * string reaches the result only through `modelLabel` or the known plan names.
 *
 * A usage record that does not read (a torn line with more lines after it, a
 * count that is not a number, a time that does not parse) marks the result
 * `partial`. A torn last line is the program still writing, and is not one.
 */
import { attempt } from "../outcome.ts";
import { isoFromMs, parseMs } from "../time.ts";
import type { QuotaReading, SessionTelemetry, TimedUsage } from "./port.ts";
import {
  addToModel,
  badCount,
  modelLabel,
  type TokenAnatomy,
  tokenCount,
} from "./token-anatomy.ts";

type Line = Record<string, unknown>;
type Window = { sinceMs: number; untilMs: number };

/** The plan names a program writes; another text is not carried. */
const PLAN =
  /^(free|go|plus|pro|prolite|pro_lite|max|team|business|enterprise|edu|education)$/i;

function mapping(value: unknown): Line | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Line)
    : null;
}

function parsed(text: string): Line | null {
  const value = attempt("torn", "not JSON", () => JSON.parse(text));
  return value.ok ? mapping(value.value) : null;
}

/** Whether a reader's lines held a record it could not count. */
class Faults {
  private partial = false;
  private torn = false;
  /** Called for every line: one after a torn line shows the program was not still writing it. */
  next(): void {
    if (this.torn) this.partial = true;
    this.torn = false;
  }
  /** The line as a record; `null` for a torn one. */
  parse(text: string): Line | null {
    const record = parsed(text);
    if (record === null) this.torn = true;
    return record;
  }
  bad(): void {
    this.partial = true;
  }
  /** Marks a fault when any of `values` is present and not a count. */
  counts(...values: unknown[]): boolean {
    const bad = values.some(badCount);
    if (bad) this.partial = true;
    return !bad;
  }
  get any(): boolean {
    return this.partial;
  }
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
  timed: TimedUsage[],
  faults: Faults,
  quota: QuotaReading | null = null,
  parentSession: string | null = null,
): SessionTelemetry {
  const byModel = new Map<string, TokenAnatomy>();
  for (const { model, tokens } of timed)
    addToModel(byModel, model, { ...tokens });
  return {
    byModel: Object.fromEntries(byModel),
    timed,
    requests: timed.length,
    partial: faults.any,
    quota,
    parentSession,
  };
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
  const requests = new Map<
    string,
    { model: string; anatomy: TokenAnatomy; atMs: number }
  >();
  const faults = new Faults();
  return {
    line(text: string): void {
      faults.next();
      // Only an assistant record carries usage; the rest are not parsed.
      if (!text.includes('"assistant"') || !text.includes('"usage"')) return;
      const record = faults.parse(text);
      if (record === null || record.type !== "assistant") return;
      const message = mapping(record.message);
      const usage = mapping(message?.usage);
      if (message === null || usage === null) return;
      if (typeof message.model === "string" && message.model.startsWith("<"))
        return;
      const atMs = timeOf(record);
      if (!Number.isFinite(atMs)) faults.bad();
      if (!inWindow(atMs, window)) return;
      faults.counts(
        usage.input_tokens,
        usage.cache_creation_input_tokens,
        usage.cache_read_input_tokens,
        usage.output_tokens,
        mapping(usage.output_tokens_details)?.thinking_tokens,
      );
      const key = claudeKey(record, message);
      if (key === null) return;
      requests.set(key, {
        model: modelLabel(message.model),
        anatomy: claudeAnatomy(usage),
        atMs,
      });
    },
    result(): SessionTelemetry {
      const timed = [...requests.values()].map(({ model, anatomy, atMs }) => ({
        atMs,
        model,
        tokens: anatomy,
      }));
      return result(timed, faults);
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

/**
 * Whether the first total after a `session_meta` continues the one before or
 * started again: a request's own usage equal to the total shows a new
 * counter. A subagent's rollout carries its parent's record without a new
 * counter, so the record alone shows neither.
 */
function sinceMeta(info: Line | null, now: CodexTotal) {
  const last = mapping(info?.last_token_usage);
  if (last === null) return "unknown";
  const own = codexTotal(last);
  return own.input === now.input && own.output === now.output
    ? "restarted"
    : "continued";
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

/** The last moment a report's time form holds: the end of the year 9999. */
const LAST_MS = 253_402_300_799_999;

/** A `resets_at` in epoch seconds as a report time; `null` for none or one out of range. */
function resetTime(value: unknown): string | null {
  return typeof value === "number" && value > 0 && value * 1000 <= LAST_MS
    ? isoFromMs(value * 1000)
    : null;
}

/** One window of Codex's `rate_limits`; `null` when it does not read. */
function codexWindow(name: string, value: unknown) {
  const window = mapping(value);
  const usedPercent = percent(window?.used_percent);
  if (window === null || usedPercent === null) return null;
  const minutes = window.window_minutes;
  return {
    name,
    usedPercent,
    windowMinutes:
      typeof minutes === "number" && Number.isFinite(minutes) && minutes > 0
        ? Math.round(minutes)
        : null,
    resetsAt: resetTime(window.resets_at),
  };
}

/** Whether a window of `rate_limits` names a reset that is not a time. */
function badReset(limits: unknown): boolean {
  return ["primary", "secondary"].some((name) => {
    const resets = mapping(mapping(limits)?.[name])?.resets_at;
    return (
      resets !== undefined && resets !== null && resetTime(resets) === null
    );
  });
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

/** A Codex session id: a UUID. */
const CODEX_SESSION =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function sessionId(value: unknown): string | null {
  const id = typeof value === "string" ? value.toLowerCase() : null;
  return id !== null && CODEX_SESSION.test(id) ? id : null;
}

/**
 * Which session a Codex rollout belongs to, from its `session_meta`
 * records: the first names the rollout's own session, and a subagent's
 * names the session it was started from in `session_id` (the root of its
 * tree) or in a later record that carries the parent's own id.
 */
class CodexLineage {
  private own: string | null = null;
  parent: string | null = null;
  meta(payload: Line): void {
    const id = sessionId(payload.id);
    if (this.own === null) {
      this.own = id;
      const root = sessionId(payload.session_id);
      if (root !== null && root !== id) this.parent = root;
      return;
    }
    if (this.parent === null && id !== null && id !== this.own)
      this.parent = id;
  }
}

/** The kind of Codex record a line holds, read from its text before it is parsed; `null` for one the reader skips. */
function codexKind(text: string): "count" | "turn" | "session" | null {
  if (text.includes('"token_count"')) return "count";
  if (text.includes('"turn_context"')) return "turn";
  return text.includes('"session_meta"') ? "session" : null;
}

/** A total's raw counts, as the checks read them. */
function totalFields(total: Line): unknown[] {
  return [
    total.input_tokens,
    total.cached_input_tokens,
    total.cache_write_input_tokens,
    total.output_tokens,
    total.reasoning_output_tokens,
  ];
}

/** Reads one Codex rollout's requests in `window`, and its newest quota reading before the window's end. */
export function codexTelemetryReader(window: Window) {
  const timed: TimedUsage[] = [];
  const faults = new Faults();
  const lineage = new CodexLineage();
  let model = modelLabel(null);
  let before: CodexTotal | null = null;
  let afterMeta = false;
  let quota: QuotaReading | null = null;
  let quotaMs = Number.NEGATIVE_INFINITY;
  const count = (at: number, info: Line | null) => {
    const total = mapping(info?.total_token_usage);
    // A corrupt total is skipped, so it does not change the next difference.
    if (total === null || !faults.counts(...totalFields(total))) return;
    const now = codexTotal(total);
    const since =
      afterMeta && before !== null ? sinceMeta(info, now) : "continued";
    const delta = codexDelta(since === "restarted" ? null : before, now);
    // With nothing to tell by, the difference is counted, as a floor.
    if (since === "unknown" && delta !== now) faults.bad();
    afterMeta = false;
    before = now;
    if (!inWindow(at, window) || delta.input + delta.output === 0) return;
    const tokens = codexAnatomy(
      delta,
      info?.last_usage_includes_reasoning !== false,
    );
    timed.push({ atMs: at, model, tokens });
  };
  const read = (at: number, limits: unknown) => {
    if (!Number.isFinite(at) || at >= window.untilMs || at < quotaMs) return;
    if (badReset(limits)) faults.bad();
    const reading = codexQuota(limits, at);
    if (reading === null) return;
    quota = reading;
    quotaMs = at;
  };
  return {
    line(text: string): void {
      faults.next();
      const kind = codexKind(text);
      if (kind === null) return;
      const record = faults.parse(text);
      const payload = mapping(record?.payload);
      if (record === null || payload === null) return;
      if (kind === "session" && record.type === "session_meta") {
        afterMeta = true;
        lineage.meta(payload);
      }
      if (kind === "turn" && record.type === "turn_context")
        model = modelLabel(payload.model);
      if (kind !== "count" || payload.type !== "token_count") return;
      const at = timeOf(record);
      if (!Number.isFinite(at)) faults.bad();
      count(at, mapping(payload.info));
      read(at, payload.rate_limits);
    },
    result(): SessionTelemetry {
      return result(timed, faults, quota, lineage.parent);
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

/** Reads the events one OpenCode pass printed: every finished step, under the model it names. Its events carry no time, so none is `timed`. */
export function openCodeTelemetryReader(_window: Window) {
  const byModel = new Map<string, TokenAnatomy>();
  const faults = new Faults();
  let requests = 0;
  return {
    line(text: string): void {
      faults.next();
      if (!text.includes('"step_finish"')) return;
      const event = faults.parse(text.trim());
      if (event === null || event.type !== "step_finish") return;
      const part = mapping(event.part);
      const tokens = mapping(part?.tokens);
      const cache = mapping(tokens?.cache);
      faults.counts(
        tokens?.input,
        cache?.write,
        cache?.read,
        tokens?.output,
        tokens?.reasoning,
      );
      const anatomy = openCodeAnatomy(part);
      if (anatomy === null) return;
      requests++;
      addToModel(byModel, modelLabel(part?.modelID ?? null), anatomy);
    },
    result(): SessionTelemetry {
      return {
        ...result([], faults),
        byModel: Object.fromEntries(byModel),
        requests,
      };
    },
  };
}
