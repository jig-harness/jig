/**
 * A confirmed transient provider transport reset — the socket-level `ECONNRESET`
 * a harness pass or the per-launch provider forwarder reported — read from a
 * pass's output, apart from an account refusal (`provider-refusal.ts`).
 *
 * Jig reads only the confirmed error forms:
 *
 * - a harness transport line at the start of a line (after an optional
 *   `[timestamp]` and `API Error:`/`ERROR:` prefix): `Transport: ECONNRESET…`;
 * - an OpenCode error event (a whole JSON line `{"type":"error",…}`) whose
 *   `error.message` names `Transport: ECONNRESET`;
 * - the forwarder's `502 jig_upstream_error` body, either as a JSON line or
 *   inside an OpenCode error event's `response.body`, or a harness error line
 *   naming both `502` and `jig_upstream_error`.
 *
 * An output that also carries an account refusal (`401`, `402`, `429`) is no
 * transport reset: the account wall explains the stop first.
 */
import { currentMs } from "../time.ts";
import { swallow } from "../errors.ts";
import { classifyProviderRefusal } from "./provider-refusal.ts";

/** Where a transient transport reset was reported. */
export type ProviderTransportResetSource = "harness" | "forwarder";

/** A confirmed transient provider transport reset, read. */
export interface ProviderTransportReset {
  /** The transport error code named: `ECONNRESET`. */
  code: "ECONNRESET";
  /** Which confirmed form reported it. */
  source: ProviderTransportResetSource;
  /** One line a person reads; no raw request, response or credential text. */
  evidence: string;
}

/** The phrase the driver logs when `drive.pass_transport_retries` is spent. */
export const TRANSPORT_BUDGET_SPENT =
  "provider transport retry budget is spent";

/** The configuration key that bounds a drive's transport restarts. */
export const TRANSPORT_RETRY_SETTING = "drive.pass_transport_retries";

const RESET_MESSAGE = /\bTransport:[ \t]*ECONNRESET\b/;
const RESET_LINE =
  /^[ \t]*(?:\[[^\]\n]*\][ \t]*)?(?:API Error:?|ERROR:|Error:)?[ \t]*Transport:[ \t]*ECONNRESET\b/;
const FORWARDER_TYPE = "jig_upstream_error";
const FORWARDER_LINE =
  /^[ \t]*(?:\[[^\]\n]*\][ \t]*)?(?:API Error:?|ERROR:|Error:)[ \t]*(?=[^\n]*\b502\b)(?=[^\n]*\bjig_upstream_error\b)/;
const MAX_JSON_DEPTH = 5;

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

function jsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const value: unknown = JSON.parse(trimmed);
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch (error) {
    swallow(
      error,
      "the provider transport output line could not be read as JSON",
    );
    return null;
  }
}

/** Whether `value` (or its JSON text) is the forwarder's `jig_upstream_error` body. */
function forwarderBody(value: unknown, depth = 0): boolean {
  if (depth > MAX_JSON_DEPTH) return false;
  const body = typeof value === "string" ? jsonObject(value) : value;
  if (typeof body !== "object" || body === null || Array.isArray(body))
    return false;
  const record = body as Record<string, unknown>;
  const error = record.error;
  if (typeof error === "object" && error !== null)
    if (field(error, "type") === FORWARDER_TYPE && record.status === 502)
      return true;
  if (record.type === FORWARDER_TYPE && record.status === 502) return true;
  return (
    (error !== undefined && forwarderBody(error, depth + 1)) ||
    (typeof record.message === "string" &&
      /\bjig_upstream_error\b/.test(record.message) &&
      record.status === 502)
  );
}

function openCodeTransport(line: string): ProviderTransportReset | null {
  const event = jsonObject(line);
  if (event === null || field(event, "type") !== "error") return null;
  const error = field(event, "error");
  if (typeof error !== "object" || error === null || Array.isArray(error))
    return null;
  const response = field(error, "response");
  if (
    forwarderBody(error) ||
    forwarderBody(field(response, "body")) ||
    forwarderBody(field(field(response, "data"), "body"))
  )
    return forwarderReset();
  const message = field(error, "message");
  if (typeof message === "string" && RESET_MESSAGE.test(message))
    return harnessReset();
  return null;
}

function harnessReset(): ProviderTransportReset {
  return {
    code: "ECONNRESET",
    source: "harness",
    evidence: "the harness reported a Transport: ECONNRESET transport reset",
  };
}

function forwarderReset(): ProviderTransportReset {
  return {
    code: "ECONNRESET",
    source: "forwarder",
    evidence: "the provider forwarder answered 502 jig_upstream_error",
  };
}

function transportResetOnLine(line: string): ProviderTransportReset | null {
  if (line.trim() === "") return null;
  if (line.trimStart().startsWith("{")) {
    const found = openCodeTransport(line);
    if (found !== null) return found;
    return forwarderBody(line) ? forwarderReset() : null;
  }
  if (RESET_LINE.test(line)) return harnessReset();
  if (FORWARDER_LINE.test(line)) return forwarderReset();
  return null;
}

/**
 * The confirmed transient provider transport reset `text` reports, read at
 * `observedMs`; `null` when it reports none, or when an account refusal
 * (`401`, `402`, `429`) also appears. `harness` restricts what
 * `classifyProviderRefusal` reads, as for a pass of that harness.
 */
export function classifyProviderTransportReset(
  text: string,
  observedMs: number = currentMs(),
  harness?: string,
): ProviderTransportReset | null {
  if (classifyProviderRefusal(text, observedMs, null, harness) !== null)
    return null;
  for (const line of text.split("\n")) {
    const reset = transportResetOnLine(line);
    if (reset !== null) return reset;
  }
  return null;
}

/** Whether `text` reports a confirmed transient provider transport reset. */
export function hasProviderTransportReset(
  text: string,
  observedMs: number = currentMs(),
  harness?: string,
): boolean {
  return classifyProviderTransportReset(text, observedMs, harness) !== null;
}

/** Whether the driver's output says its transport retry budget was spent. */
export function transportBudgetSpent(text: string): boolean {
  return text.includes(TRANSPORT_BUDGET_SPENT);
}
