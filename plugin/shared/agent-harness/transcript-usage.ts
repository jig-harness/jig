/**
 * What a pass used, read from its program's transcript: the `usage`
 * operation of Claude Code and Codex (`port.ts`). Neither program prints a
 * usage summary on a plain headless pass, so the transcript each writes is
 * the usage output.
 *
 * - **Claude Code** writes an `assistant` record per content block, each
 *   carrying the request's `message.usage` and `message.model`. A request is
 *   counted once, by its message id, at its last record. Its input is the
 *   uncached, cache-written and cache-read input together, so a price that
 *   does not separate cached input prices it conservatively. A cost is taken
 *   only where every request's usage carries the provider's own (`cost`, in
 *   US dollars, as a provider that reports cost writes it); Claude Code's own
 *   estimate is at its vendor's prices, not the provider's, and is not read.
 * - **Codex** writes `token_count` events whose `total_token_usage` is the
 *   session's running total, and a `turn_context` naming the model. Its
 *   transcript carries no cost. Its input includes the cached input, which
 *   it counts apart (`cached_input_tokens`) and which is read from the
 *   cache; it counts no cache writes, and its output includes reasoning.
 *
 * Each also reports its tokens by kind (`tokens`): the uncached input, the
 * cache-written and cache-read input, and the output.
 */
import { failed, ok, type Outcome } from "../outcome.ts";
import type { HarnessUsage, NotSupplied } from "./port.ts";

type Line = Record<string, unknown>;

function lines(text: string): Line[] | null {
  const out: Line[] = [];
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    try {
      const value: unknown = JSON.parse(raw);
      if (typeof value !== "object" || value === null || Array.isArray(value))
        return null;
      out.push(value as Line);
    } catch {
      // A torn transcript must not make the rest look complete.
      return null;
    }
  }
  return out;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function mapping(value: unknown): Line | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Line)
    : null;
}

interface Request {
  input: number;
  uncached: number;
  cacheWrite: number;
  cacheRead: number;
  output: number;
  model: string | null;
  cost: number | null;
}

interface CodexTotal {
  input: number;
  cached: number;
  output: number;
}

/** The key a Claude Code request is counted once under: its message id, else its request id, else the record's own. */
function requestKey(record: Line, message: Line): string | null {
  for (const key of [message.id, record.requestId, record.uuid])
    if (typeof key === "string") return key;
  return null;
}

/** The model a message names; `null` for a synthetic one (`<synthetic>`). */
function modelOf(message: Line): string | null {
  return typeof message.model === "string" && !message.model.startsWith("<")
    ? message.model
    : null;
}

/** One Claude Code request's usage, or `invalid` when a request's usage does not read. */
function claudeRequest(
  record: Line,
): { key: string; request: Request } | "invalid" | null {
  if (record.type !== "assistant") return null;
  const message = mapping(record.message);
  // An assistant record with no message is not a request record. Once a
  // message is present, however, missing usage must make the pass unavailable:
  // skipping it would settle and price an incomplete request set.
  if (message === null) return null;
  const usage = mapping(message.usage);
  if (usage === null) return "invalid";
  const key = requestKey(record, message);
  if (key === null) return null;
  const cost = usage.cost;
  const uncached = count(usage.input_tokens);
  const cacheWrite = count(usage.cache_creation_input_tokens);
  const cacheRead = count(usage.cache_read_input_tokens);
  const output = count(usage.output_tokens);
  if (
    uncached === null ||
    cacheWrite === null ||
    cacheRead === null ||
    output === null
  )
    return "invalid";
  return {
    key,
    request: {
      input: uncached + cacheWrite + cacheRead,
      uncached,
      cacheWrite,
      cacheRead,
      output,
      model: modelOf(message),
      cost: typeof cost === "number" && Number.isFinite(cost) ? cost : null,
    },
  };
}

/** The model that wrote the most output among `requests`. */
function mainModel(requests: readonly Request[]): string | null {
  const output = new Map<string, number>();
  for (const r of requests)
    if (r.model !== null)
      output.set(r.model, (output.get(r.model) ?? 0) + r.output + 1);
  let best: string | null = null;
  for (const [model, total] of output)
    if (best === null || total > (output.get(best) ?? 0)) best = model;
  return best;
}

/** The last running Codex total in a token-count event, or `invalid` when its counts do not read. */
function codexTotal(record: Line): CodexTotal | "invalid" | null {
  const payload = mapping(record.payload);
  if (record.type !== "event_msg" || payload?.type !== "token_count")
    return null;
  const total = mapping(mapping(payload.info)?.total_token_usage);
  if (total === null) return null;
  const input = count(total.input_tokens);
  const cached = count(total.cached_input_tokens);
  const output = count(total.output_tokens);
  if (input === null || cached === null || output === null) return "invalid";
  return {
    input,
    // The cached input is part of the input, never more than it.
    cached: Math.min(cached, input),
    output,
  };
}

/** What a Claude Code transcript (one or several, joined by newlines) reports a pass used. */
export function claudeCodeUsage(
  text: string,
): Outcome<HarnessUsage, NotSupplied> {
  const requests = new Map<string, Request>();
  const transcript = lines(text);
  if (transcript === null)
    return failed("not-supplied", "the transcript is malformed or incomplete");
  for (const record of transcript) {
    const read = claudeRequest(record);
    if (read === "invalid")
      return failed("not-supplied", "the transcript has invalid token counts");
    if (read !== null) requests.set(read.key, read.request);
  }
  const all = [...requests.values()];
  // No request read: the usage is unknown, never zero.
  if (all.length === 0)
    return failed("not-supplied", "the transcript reports no usage");
  const costs = all.map((r) => r.cost);
  const sum = (of: (r: Request) => number) =>
    all.reduce((total, r) => total + of(r), 0);
  return ok({
    inputTokens: sum((r) => r.input),
    outputTokens: sum((r) => r.output),
    model: mainModel(all),
    costUsd:
      all.length > 0 && costs.every((c) => c !== null)
        ? costs.reduce((total: number, c) => total + (c ?? 0), 0)
        : null,
    tokens: {
      input: sum((r) => r.uncached),
      cacheWrite: sum((r) => r.cacheWrite),
      cacheRead: sum((r) => r.cacheRead),
      output: sum((r) => r.output),
    },
  });
}

/** What a Codex rollout (one or several, joined by newlines) reports a pass used: each session's last running total. */
export function codexUsage(text: string): Outcome<HarnessUsage, NotSupplied> {
  let input = 0;
  let cached = 0;
  let output = 0;
  let session: CodexTotal | null = null;
  let model: string | null = null;
  let counted = false;
  const transcript = lines(text);
  if (transcript === null)
    return failed("not-supplied", "the transcript is malformed or incomplete");
  for (const record of transcript) {
    if (record.type === "session_meta" && session !== null) {
      input += session.input;
      cached += session.cached;
      output += session.output;
      counted = true;
      session = null;
    }
    const payload = mapping(record.payload);
    if (record.type === "turn_context" && typeof payload?.model === "string")
      model = payload.model;
    const total = codexTotal(record);
    if (total === "invalid")
      return failed("not-supplied", "the transcript has invalid token counts");
    if (total !== null) session = total;
  }
  if (session !== null) {
    input += session.input;
    cached += session.cached;
    output += session.output;
    counted = true;
  }
  if (!counted)
    return failed("not-supplied", "the transcript reports no usage");
  return ok({
    inputTokens: input,
    outputTokens: output,
    model,
    costUsd: null,
    // A rollout names no cache writes: its cached input is what was read.
    tokens: {
      input: input - cached,
      cacheWrite: 0,
      cacheRead: cached,
      output,
    },
  });
}
