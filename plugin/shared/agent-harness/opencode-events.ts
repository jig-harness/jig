/**
 * What OpenCode prints on a headless pass run with `--format json`: one JSON
 * event per line, each carrying the session it belongs to (`sessionID`,
 * `ses_…`). Three kinds are read here:
 *
 * - **`step_finish`**: one model request ended. Its `part` carries the
 *   request's `cost` in US dollars and its `tokens`: `input` (uncached),
 *   `output`, `reasoning`, and `cache.read` and `cache.write`. A pass's
 *   usage is the sum over its steps. Its input is the uncached, cache-read
 *   and cache-written input together and its output the output and
 *   reasoning together, so a price that does not separate cached input or
 *   reasoning prices it conservatively, as Claude Code's reading does. A
 *   cost is taken only where every step carries one.
 * - **`error`**: the pass stopped on an error, a provider's refusal among
 *   them; `shared/outbound/provider-refusal.ts` reads that event's class.
 * - The `sessionID` any event carries names the session.
 *
 * Nothing here keeps an event's free text: a pass's events can carry what
 * it read, the credential included.
 */
import { failed, ok, type Outcome } from "../outcome.ts";
import { classifyProviderRefusal } from "../outbound/provider-refusal.ts";
import type { HarnessUsage, NotSupplied, StopClass } from "./port.ts";

type Event = Record<string, unknown>;

/** An OpenCode session id. */
const SESSION = /^ses_[A-Za-z0-9]{8,64}$/;

function mapping(value: unknown): Event | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Event)
    : null;
}

/** The events in `text`, one per line; a line that is not one (a torn last line, a log line) is skipped. */
function events(text: string): Event[] {
  const out: Event[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line.startsWith("{")) continue;
    try {
      const event = mapping(JSON.parse(line));
      if (event !== null) out.push(event);
    } catch {
      // Not an event: OpenCode was still writing it, or another program printed the line.
    }
  }
  return out;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

/** Accumulates finished-step usage without retaining an OpenCode event stream. */
export function openCodeUsageCollector() {
  let input = 0;
  let output = 0;
  let cost = 0;
  let costed = true;
  let steps = 0;
  let remainder = "";

  const read = (line: string) => {
    const event = events(line)[0];
    if (event?.type !== "step_finish") return;
    const part = mapping(event.part);
    const tokens = mapping(part?.tokens);
    steps++;
    if (part === null || tokens === null) {
      costed = false;
      return;
    }
    const cache = mapping(tokens.cache);
    input += count(tokens.input) + count(cache?.read) + count(cache?.write);
    output += count(tokens.output) + count(tokens.reasoning);
    if (typeof part.cost === "number" && Number.isFinite(part.cost))
      cost += Math.max(0, part.cost);
    else costed = false;
  };

  return {
    write(chunk: string) {
      const lines = `${remainder}${chunk}`.split("\n");
      remainder = lines.pop() ?? "";
      for (const line of lines) read(line);
    },
    finish(): HarnessUsage | null {
      if (remainder !== "") read(remainder);
      return steps === 0
        ? null
        : {
            inputTokens: input,
            outputTokens: output,
            model: null,
            costUsd: costed ? cost : null,
          };
    },
  };
}

/** The session id the first event of `output` names; `null` when none names one. */
export function openCodeSessionIn(output: string | undefined): string | null {
  for (const event of events(output ?? "")) {
    const id = event.sessionID;
    if (typeof id === "string" && SESSION.test(id)) return id;
  }
  return null;
}

/** What a pass's printed events (one pass's or several, joined by newlines) report it used: the sum of its steps. */
export function openCodeUsage(
  text: string,
): Outcome<HarnessUsage, NotSupplied> {
  let input = 0;
  let output = 0;
  let cost = 0;
  let costed = true;
  let steps = 0;
  for (const event of events(text)) {
    if (event.type !== "step_finish") continue;
    const part = mapping(event.part);
    const tokens = mapping(part?.tokens);
    steps++;
    // A step whose tokens do not read leaves the pass's cost unknown, never undercounted.
    if (part === null || tokens === null) {
      costed = false;
      continue;
    }
    const cache = mapping(tokens.cache);
    input += count(tokens.input) + count(cache?.read) + count(cache?.write);
    output += count(tokens.output) + count(tokens.reasoning);
    if (typeof part.cost === "number" && Number.isFinite(part.cost))
      cost += Math.max(0, part.cost);
    else costed = false;
  }
  // No step read: the usage is unknown, never zero.
  if (steps === 0)
    return failed("not-supplied", "the pass printed no finished step");
  return ok({
    inputTokens: input,
    outputTokens: output,
    model: null,
    costUsd: costed ? cost : null,
  });
}

const CLASS_OF_REFUSAL = {
  "rate-limited": "rate-limited",
  "too-costly": "too-costly",
  unauthorized: "auth",
} as const satisfies Record<string, StopClass>;

/**
 * An exit and the pass's printed events as a failure class: `ok` for exit
 * 0, `timeout` for a pass a signal stopped (the deadline's kill), the
 * provider's refusal its error event reports (HTTP 429, 402, 401, an
 * entitlement refused or an allowance spent), else `failure`.
 */
export function openCodeStop(
  code: number | null,
  output: string,
): Outcome<StopClass, NotSupplied> {
  if (code === 0) return ok("ok");
  if (code === null) return ok("timeout");
  const refusal = classifyProviderRefusal(output, 0);
  return ok(refusal === null ? "failure" : CLASS_OF_REFUSAL[refusal.class]);
}
