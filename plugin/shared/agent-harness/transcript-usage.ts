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
 *   A total that went down started again, as did the first one after a
 *   `session_meta` whose own request (`last_token_usage`) is the whole of
 *   it; a repeated `session_meta` otherwise continues the total. Where the
 *   record lacks valid request counts, a total that did not go down may be
 *   either, so the usage is unavailable rather than a floor.
 *
 * Each also reports its tokens by kind (`tokens`): the uncached input, the
 * cache-written and cache-read input, and the output; and, where more than
 * one model used them, each model's input and output (`byModel`), so each is
 * priced at its own rate.
 *
 * Claude Code files a session's subagents apart, so its transcripts are read
 * through one request index (`claudeCodeUsageBySource`). Each transcript must
 * report usage, and a request shared by two is counted for the first one.
 * Codex's rollouts are each read on their own and summed (`codexUsageBySource`).
 */
import { swallow } from "../errors.ts";
import { failed, ok, type Outcome } from "../outcome.ts";
import type {
  HarnessUsage,
  ModelUsage,
  NotSupplied,
  SourcedUsage,
} from "./port.ts";
import { codexDelta, sinceMeta } from "./session-telemetry.ts";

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
    } catch (error) {
      swallow(error, "a torn transcript must not make the rest look complete");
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

/** The model a message names; `null` for an empty or synthetic one (`<synthetic>`). */
function modelOf(message: Line): string | null {
  return typeof message.model === "string" &&
    message.model !== "" &&
    !message.model.startsWith("<")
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
  // A request with nothing to count it under cannot be left out either.
  const key = requestKey(record, message);
  if (key === null) return "invalid";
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

/** The model that wrote the most output among the requests that used tokens, or among all of them where none did. */
function mainModel(requests: readonly Request[]): string | null {
  const used = requests.filter((r) => r.input + r.output > 0);
  const output = new Map<string, number>();
  for (const r of used.length > 0 ? used : requests)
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

/** One Codex rollout, read on its own. */
interface CodexRollout {
  usage: HarnessUsage;
  rises: ModelUsage[];
}

function usedTokens(use: ModelUsage): boolean {
  return use.inputTokens + use.outputTokens > 0;
}

/**
 * The model of the last rise that used tokens, so where one model used them
 * all it is that one, and a later turn that used nothing does not name the
 * usage. `named` where no rise used any.
 */
function codexModel(
  rises: readonly ModelUsage[],
  named: string | null,
): string | null {
  const last = rises.findLast(usedTokens);
  return last === undefined ? named : last.model;
}

/**
 * Each model's share of `uses`; `undefined` where at most one named model used
 * tokens, and `model` and the totals then say it all. Tokens no record names a
 * model for keep their own share even alone, so settlement never prices them at
 * the launch's model or a list's one entry.
 */
function byModelOf(uses: readonly ModelUsage[]): ModelUsage[] | undefined {
  const models = new Map<string | null, ModelUsage>();
  for (const use of uses) {
    if (!usedTokens(use)) continue;
    const sum = models.get(use.model);
    models.set(use.model, {
      model: use.model,
      inputTokens: (sum?.inputTokens ?? 0) + use.inputTokens,
      outputTokens: (sum?.outputTokens ?? 0) + use.outputTokens,
    });
  }
  return models.size > 1 || models.has(null) ? [...models.values()] : undefined;
}

/** One request of the index, and the transcript that first held it. */
interface Indexed {
  source: number;
  request: Request;
}

/** Add one transcript's requests to the index; why it does not read, else `null`. */
function indexClaudeCode(
  requests: Map<string, Indexed>,
  text: string,
  source: number,
): string | null {
  const transcript = lines(text);
  if (transcript === null) return "the transcript is malformed or incomplete";
  let counted = false;
  for (const record of transcript) {
    const read = claudeRequest(record);
    if (read === "invalid") return "the transcript has invalid token counts";
    if (read === null) continue;
    counted = true;
    requests.set(read.key, {
      source: requests.get(read.key)?.source ?? source,
      request: read.request,
    });
  }
  return counted ? null : "the transcript reports no usage";
}

/** The whole usage of `all` requests. */
function claudeTotal(all: readonly Request[]): HarnessUsage {
  const costs = all.map((r) => r.cost);
  const sum = (of: (r: Request) => number) =>
    all.reduce((total, r) => total + of(r), 0);
  const byModel = byModelOf(
    all.map((r) => ({
      model: r.model,
      inputTokens: r.input,
      outputTokens: r.output,
    })),
  );
  return {
    inputTokens: sum((r) => r.input),
    outputTokens: sum((r) => r.output),
    model: mainModel(all),
    costUsd: costs.every((c) => c !== null)
      ? costs.reduce((total: number, c) => total + (c ?? 0), 0)
      : null,
    tokens: {
      input: sum((r) => r.uncached),
      cacheWrite: sum((r) => r.cacheWrite),
      cacheRead: sum((r) => r.cacheRead),
      output: sum((r) => r.output),
    },
    ...(byModel === undefined ? {} : { byModel }),
  };
}

/** What several Claude Code transcripts report together, and each one's share of the tokens. */
export function claudeCodeUsageBySource(
  sources: readonly string[],
  sessionCount = sources.length,
): Outcome<SourcedUsage, NotSupplied> {
  const requests = new Map<string, Indexed>();
  for (const [source, text] of sources.entries()) {
    const unread = indexClaudeCode(requests, text, source);
    if (unread !== null) return failed("not-supplied", unread);
  }
  if (sources.length === 0)
    return failed("not-supplied", "the transcript reports no usage");
  const shares = sources.map(() => 0);
  const all = [...requests.values()];
  for (const { source, request } of all)
    shares[source] = (shares[source] ?? 0) + request.input + request.output;
  const usage = claudeTotal(all.map((r) => r.request));
  const ownSessions = Math.max(0, sessionCount);
  const sessionModel = mainModel(
    all.filter((r) => r.source < ownSessions).map((r) => r.request),
  );
  return ok({ usage, shares, sessionModel });
}

/** What a Claude Code transcript (one or several, joined by newlines) reports a pass used. */
export function claudeCodeUsage(
  text: string,
): Outcome<HarnessUsage, NotSupplied> {
  const read = claudeCodeUsageBySource([text]);
  return read.ok ? ok(read.value.usage) : read;
}

/**
 * What several Codex rollouts report together: the sum of each one's own read,
 * so no running total or model carries from one into the next. Unavailable
 * unless each one reads, so a sibling's total never stands for a whole launch.
 */
export function codexUsageBySource(
  sources: readonly string[],
  sessionCount = sources.length,
): Outcome<SourcedUsage, NotSupplied> {
  const rollouts: CodexRollout[] = [];
  for (const text of sources) {
    const read = codexRollout(text);
    if (!read.ok) return read;
    rollouts.push(read.value);
  }
  if (rollouts.length === 0)
    return failed("not-supplied", "the transcript reports no usage");
  const ownSessions = rollouts.slice(0, Math.max(0, sessionCount));
  const ownRises = ownSessions.flatMap((r) => r.rises);
  const sessionModel = codexModel(
    ownRises,
    ownSessions.at(-1)?.usage.model ?? null,
  );
  return ok({
    usage: codexTotalOf(rollouts),
    shares: rollouts.map((r) => r.usage.inputTokens + r.usage.outputTokens),
    sessionModel,
  });
}

/** The whole usage of rollouts read apart, each model's share kept. */
function codexTotalOf(rollouts: readonly CodexRollout[]): HarnessUsage {
  const sum = (of: (usage: HarnessUsage) => number) =>
    rollouts.reduce((total, r) => total + of(r.usage), 0);
  const rises = rollouts.flatMap((r) => r.rises);
  const byModel = byModelOf(rises);
  return {
    ...(byModel === undefined ? {} : { byModel }),
    inputTokens: sum((u) => u.inputTokens),
    outputTokens: sum((u) => u.outputTokens),
    model: codexModel(rises, rollouts.at(-1)?.usage.model ?? null),
    costUsd: null,
    tokens: {
      input: sum((u) => u.tokens?.input ?? 0),
      cacheWrite: 0,
      cacheRead: sum((u) => u.tokens?.cacheRead ?? 0),
      output: sum((u) => u.tokens?.output ?? 0),
    },
  };
}

/** What a Codex rollout reports a pass used, counting each rise once. */
export function codexUsage(text: string): Outcome<HarnessUsage, NotSupplied> {
  const read = codexRollout(text);
  return read.ok ? ok(read.value.usage) : read;
}

/** The non-empty model a Codex `turn_context` record names, or `null`. */
function turnContextModel(record: Line): string | null {
  if (record.type !== "turn_context") return null;
  const model = mapping(record.payload)?.model;
  return typeof model === "string" && model !== "" ? model : null;
}

/**
 * What a record's `total` adds to `before`. `null` when it is the first after
 * a `session_meta` and nothing tells whether the counter started again: the
 * difference is then only a floor, which must not be priced as the usage.
 */
function codexRise(
  record: Line,
  total: CodexTotal,
  before: CodexTotal | null,
  afterMeta: boolean,
): CodexTotal | null {
  if (!afterMeta || before === null) return codexDelta(before, total);
  const since = sinceMeta(mapping(mapping(record.payload)?.info), total);
  const delta = codexDelta(since === "restarted" ? null : before, total);
  const whole = delta.input === total.input && delta.output === total.output;
  return since === "unknown" && !whole ? null : delta;
}

/** One rollout's usage, and each rise of its running totals under the model that used it. */
function codexRollout(text: string): Outcome<CodexRollout, NotSupplied> {
  let input = 0;
  let cached = 0;
  let output = 0;
  let before: CodexTotal | null = null;
  let afterMeta = false;
  let model: string | null = null;
  let counted = false;
  const rises: ModelUsage[] = [];
  const transcript = lines(text);
  if (transcript === null)
    return failed("not-supplied", "the transcript is malformed or incomplete");
  for (const record of transcript) {
    if (record.type === "session_meta") afterMeta = true;
    const named = turnContextModel(record);
    if (named !== null) model = named;
    const total = codexTotal(record);
    if (total === "invalid")
      return failed("not-supplied", "the transcript has invalid token counts");
    if (total === null) continue;
    const delta = codexRise(record, total, before, afterMeta);
    if (delta === null)
      return failed(
        "not-supplied",
        "the transcript does not say whether its total started again",
      );
    afterMeta = false;
    before = total;
    counted = true;
    input += delta.input;
    cached += delta.cached;
    output += delta.output;
    rises.push({
      model,
      inputTokens: delta.input,
      outputTokens: delta.output,
    });
  }
  if (!counted)
    return failed("not-supplied", "the transcript reports no usage");
  const byModel = byModelOf(rises);
  const usage: HarnessUsage = {
    ...(byModel === undefined ? {} : { byModel }),
    inputTokens: input,
    outputTokens: output,
    model: codexModel(rises, model),
    costUsd: null,
    // A rollout names no cache writes: its cached input is what was read.
    tokens: {
      input: input - cached,
      cacheWrite: 0,
      cacheRead: cached,
      output,
    },
  };
  return ok({ usage, rises });
}
