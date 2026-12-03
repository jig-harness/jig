/**
 * The usage windows of an OpenCode Go account, read from OpenCode's usage
 * endpoint through the governed HTTP transport (`http.ts`;
 * design/outbound-calls.md § Model providers).
 *
 * An OpenCode Go plan bounds its use in three windows at once: a rolling one
 * of five hours, a weekly and a monthly one. The endpoint answers each as
 * `{ status, percent, resetsAt }`, where `status` is `rate-limited` once the
 * window is spent. Its address is the account's base URL's origin and
 * `/zen/go/v1/usage`, the path OpenCode's own client reads, with the
 * account's key as a bearer token.
 *
 * - **A deadline**, and the caller's signal, bound the one request.
 * - **The ledger** gains one request under the account's provider system
 *   (`model-provider:opencode-go`), keyed by a hash of the account's
 *   identity, never the key, with the operation `UsageRead`.
 * - **The budget record** holds the address for the account when the
 *   endpoint itself answers 429, so no process asks again before its
 *   `Retry-After`.
 * - **The failure classes**: a 401 or 403, or an answer whose error type is
 *   `AuthError` or `EntitlementError`, is `unauthorized`; an answer that is
 *   not this shape (a window missing, a percent that is not a finite number,
 *   a status that is not a string, a reset that is not a time) is `invalid`;
 *   every other failure is the class the transport reads.
 *
 * The key is sent in the request's header only: it never appears in a
 * reason, a ledger row, a hold or the value returned. An answer's free text
 * is never quoted; a reason names at most its status and its error type.
 */
import { isMapping } from "../config-layers.ts";
import { swallow } from "../errors.ts";
import { attempt, failed, ok, type Outcome } from "../outcome.ts";
import { isoFromMs, parseMs } from "../time.ts";
import type { BudgetGovernor } from "./budget.ts";
import { outboundFailure, type OutboundFailure } from "./failure.ts";
import { answerFailure, type HttpResult, readHttp } from "./http.ts";
import { providerSystem } from "./provider-cost.ts";

/** The path of the usage endpoint under the base URL's origin: where OpenCode's own client reads it. */
const USAGE_PATH = "/zen/go/v1/usage";

/** The provider whose accounts have usage windows to read. */
export const USAGE_PROVIDER = "opencode-go";

/** The windows, in the order a reader shows them. */
export const USAGE_WINDOWS = ["rolling", "weekly", "monthly"] as const;

export type UsageWindowName = (typeof USAGE_WINDOWS)[number];

/** One window as the endpoint reports it, its reset written as UTC to the millisecond. */
export interface UsageWindow {
  status: string;
  /** How much of the window is used, in percent; 100 or more is spent. */
  percent: number;
  resetsAt: string;
}

export type UsageWindows = Record<UsageWindowName, UsageWindow>;

/** The most of an answer's body that is read. */
const LONGEST_BODY = 64 * 1024;

/** The destination's name in a reason: never its address. */
const DESTINATION = "OpenCode Go's usage endpoint";

/** The error types an answer names that say the key is refused, or not entitled to the plan. */
const REFUSED_TYPES = new Set(["AuthError", "EntitlementError"]);

/** The usage endpoint of an account whose base URL is `baseUrl`. */
export function usageUrl(baseUrl: string): string {
  // A base URL that does not parse is sent as it is, and the transport refuses it as `invalid`.
  return URL.canParse(baseUrl)
    ? `${new URL(baseUrl).origin}${USAGE_PATH}`
    : baseUrl;
}

/** One window of an answer, read defensively; `null` when it is not the shape. */
function windowOf(value: unknown): UsageWindow | null {
  if (!isMapping(value)) return null;
  const { status, percent, resetsAt } = value;
  if (typeof status !== "string" || status === "") return null;
  if (typeof percent !== "number" || !Number.isFinite(percent)) return null;
  if (typeof resetsAt !== "string") return null;
  const resetMs = parseMs(resetsAt);
  if (!Number.isFinite(resetMs)) return null;
  return { status, percent, resetsAt: isoFromMs(resetMs) };
}

/** The windows an answer's body reports; `invalid` when any of the three is missing or not the shape. */
export function parseUsage(body: unknown): Outcome<UsageWindows, "invalid"> {
  const usage = isMapping(body) ? body.usage : undefined;
  if (!isMapping(usage))
    return failed("invalid", "the answer carries no usage windows");
  const windows: Partial<UsageWindows> = {};
  for (const name of USAGE_WINDOWS) {
    const read = windowOf(usage[name]);
    if (read === null)
      return failed(
        "invalid",
        `the answer's ${name} window is missing or not a status, a percent and a reset time`,
      );
    windows[name] = read;
  }
  return ok(windows as UsageWindows);
}

/** Whether a window is spent: the endpoint says it is rate-limited, or it is at 100% or more. */
export function windowCapped(window: UsageWindow): boolean {
  return window.status === "rate-limited" || window.percent >= 100;
}

/**
 * The spent windows whose reset is still ahead of `nowMs`, and the latest of
 * their resets: the account can launch again only once every one of them
 * has reset. `null` when none is.
 */
export function cappedUntil(
  windows: UsageWindows,
  nowMs: number,
): { resetAtMs: number; windows: UsageWindowName[] } | null {
  const capped = USAGE_WINDOWS.filter((name) => {
    const window = windows[name];
    return windowCapped(window) && parseMs(window.resetsAt) > nowMs;
  });
  if (capped.length === 0) return null;
  return {
    resetAtMs: Math.max(...capped.map((n) => parseMs(windows[n].resetsAt))),
    windows: capped,
  };
}

/** An answer's body, read up to `LONGEST_BODY` bytes; `null` when it is longer or does not read. */
async function bodyText(response: Response): Promise<string | null> {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > LONGEST_BODY) {
        reader.cancel().catch(() => undefined);
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    swallow(error, `${DESTINATION}'s answer could not be read`);
    return null;
  }
}

/** The JSON a text holds; `undefined` when it holds none. */
function jsonOf(text: string | null): unknown {
  if (text === null) return undefined;
  const parsed = attempt("invalid", "the answer's body", () =>
    JSON.parse(text),
  );
  return parsed.ok ? (parsed.value as unknown) : undefined;
}

/** The error type an answer names (`{ error: { type } }`), when it is a plain word; `null` otherwise. */
function errorType(body: unknown): string | null {
  const error = isMapping(body) ? body.error : undefined;
  const type = isMapping(error) ? error.type : undefined;
  return typeof type === "string" && /^[A-Za-z]{1,40}$/.test(type)
    ? type
    : null;
}

/** A success's windows, or `invalid` when its body is not their shape. */
function windowsAnswer(body: unknown): HttpResult<UsageWindows> {
  const windows = parseUsage(body);
  if (windows.ok) return windows;
  return {
    ok: false,
    failure: outboundFailure(
      "invalid",
      `${DESTINATION} answered in a form that does not read: ${windows.failure.reason}`,
    ),
  };
}

/** The refusal of the account's key an answer of `status` says, as `unauthorized`; `null` when it says none. */
function keyRefused(status: number, body: unknown): OutboundFailure | null {
  const type = errorType(body);
  const named = type !== null && REFUSED_TYPES.has(type);
  if (status !== 401 && status !== 403 && !named) return null;
  return outboundFailure(
    "unauthorized",
    `${DESTINATION} answered HTTP ${status}${type === null ? "" : ` (${type})`}: the account's key is refused or not entitled to the plan`,
  );
}

/** What an answer comes to: the windows, or the failure's class. */
async function readAnswer(
  response: Response,
  tookMs: number,
): Promise<HttpResult<UsageWindows>> {
  const body = jsonOf(await bodyText(response));
  const { status } = response;
  if (status >= 200 && status < 300) return windowsAnswer(body);
  const failure =
    keyRefused(status, body) ??
    answerFailure({ destination: DESTINATION }, response, tookMs) ??
    outboundFailure("invalid", `${DESTINATION} answered ${status}`);
  return { ok: false, failure };
}

/** One read of an account's windows. */
export interface UsageRequest {
  /** The account's base URL; its origin is where the endpoint is. */
  baseUrl: string;
  /** The account's identity: what the ledger and the hold are keyed by, hashed. */
  identity: string;
  /** The account's resolved key, held in memory by the caller. */
  credential: string;
  timeoutMs: number;
  signal?: AbortSignal | undefined;
  fetchImpl?: typeof fetch | undefined;
  governor?: BudgetGovernor | undefined;
}

/** Read the account's usage windows once. Never throws; a failure is one of the closed classes. */
export function readUsage(
  request: UsageRequest,
): Promise<HttpResult<UsageWindows>> {
  const system = providerSystem(USAGE_PROVIDER);
  return readHttp(
    {
      system,
      operation: "UsageRead",
      url: usageUrl(request.baseUrl),
      destination: DESTINATION,
      method: "GET",
      headers: {
        authorization: `Bearer ${request.credential}`,
        accept: "application/json",
      },
      timeoutMs: request.timeoutMs,
      signal: request.signal,
      fetchImpl: request.fetchImpl,
      governor: request.governor,
    },
    request.identity,
    readAnswer,
  );
}
