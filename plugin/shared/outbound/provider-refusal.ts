/**
 * A model provider's refusal, as a harness's program reports it, read as one
 * of the closed failure classes (design/outbound-calls.md § Model providers).
 * Jig makes no model request itself, so it reads what the program printed or
 * wrote to its transcript, in the program's own error forms only, each at the
 * start of a line: `API Error: 429 …` from Claude Code, `ERROR: … last status:
 * 429` or `ERROR: unexpected status 402` from Codex, OpenCode's error event
 * (a whole line of `opencode run --format json`: `{"type":"error",…}`), or
 * the status a transcript record carries. Another tool's error a pass printed (a forge's
 * `HTTP 401`) is no refusal of the account.
 *
 * - **402 is `too-costly`**: the account's credit is spent; waiting does not
 *   clear it. So is a 429 whose answer says the quota or the credit is spent
 *   (`insufficient_quota`), which some providers send for an empty balance.
 * - **429 is `rate-limited`**, with the reset its answer names
 *   (`Retry-After`, `try again in 20s`, `resets at <time>`), bounded at 8
 *   days, else none: the caller then chooses the wait (`provider-park.ts`).
 * - **401 is `unauthorized`**: the credential is missing, expired or refused.
 * - **OpenCode 2.x's event** carries a flat `error` object
 *   (`error.{type, status, message, response.body, retryAfterMs}`). It is read
 *   by a refusal HTTP `status` first, else by its `type`: `provider.auth` as a 401,
 *   `provider.quota` as a 402, and `provider.rate-limit` and `provider.go-limit`
 *   as a 429. For other provider errors (`provider.*` except `provider.no-route`
 *   and `provider.internal`), the message can name an entitlement (402) or a
 *   usage allowance (`quota`, `allowance`, `usage limit`, 429). Non-provider errors
 *   (`unknown`, local IO) and `provider.no-route` are never read as account
 *   refusals.
 *
 * Anything else is no refusal of these, and the caller treats the stop as it
 * would without this reading. The evidence it keeps is the status, the class
 * and the reset clause only, never the answer's free text, which can carry
 * request ids or a pass's content.
 */
import { parseMs } from "../time.ts";

/** The classes a provider's refusal of an account is read as. */
export type ProviderRefusalClass =
  | "rate-limited"
  | "too-costly"
  | "unauthorized";

/** A provider's refusal, read. */
export interface ProviderRefusal {
  class: ProviderRefusalClass;
  /** The HTTP status the program reported. */
  status: number;
  /** When a rate limit clears, as the answer named it, epoch milliseconds; `null` when it named none. */
  resetAtMs: number | null;
  /** One line a person reads: the status, the class and the reset clause. */
  evidence: string;
}

/** The furthest a named reset is believed: one further out is held to this bound, never shortened below it. */
const LONGEST_NAMED_WAIT_MS = 8 * 24 * 3_600_000;

/** The harness programs' own error forms, each at a line's start (after an optional `[timestamp]`): Claude Code's `API Error: NNN`, Codex's `ERROR: … unexpected status NNN` or `… last status: NNN`. */
const STATUS_PATTERN =
  /^[ \t]*(?:\[[^\]\n]*\][ \t]*)?(?:API Error:?[ \t]*(\d{3})|ERROR:[^\n]*?(?:unexpected status|last status:?)[ \t]*(\d{3}))/gim;

const CLASS_OF_STATUS: Readonly<Record<number, ProviderRefusalClass>> = {
  401: "unauthorized",
  402: "too-costly",
  429: "rate-limited",
};

/** Provider wording for a spent balance or quota. */
const SPENT_MESSAGE =
  /\binsufficient quota\b|exceeded your current quota|insufficient (?:credits|balance|funds)|credit balance is too low/i;
const SPENT_CODE = "insufficient_quota";
const BILLING_ERROR = "billing_error";

/** An error that says the plan does not cover the request: waiting does not clear it. */
const ENTITLEMENT = /entitlement/i;

/** An error that says a usage window's allowance is spent: its reset clears it. */
const ALLOWANCE_SPENT = /\bquota\b|\ballowance\b|usage limit/i;

/** OpenCode 2.x provider error types that map directly to refusal HTTP statuses when no refusal status is carried. */
const OPENCODE_STATUS_OF_TYPE: Readonly<Record<string, number>> = {
  "provider.auth": 401,
  "provider.quota": 402,
  "provider.rate-limit": 429,
  "provider.go-limit": 429,
};

/** OpenCode 2.x provider error types that are routing or server failures, never account refusals. */
const OPENCODE_NON_REFUSAL_TYPES = new Set([
  "provider.no-route",
  "provider.internal",
]);

/** A mapping's own field, or `undefined`. */
function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key]
    : undefined;
}

/** The parts of an OpenCode 2.x error event a reading uses: its type, message, response body, and retry delay (`retryAfterMs` or `retry-after` header), one per line. */
function eventDetail(error: unknown): string {
  const response = field(error, "response");
  const retryMs = field(error, "retryAfterMs");
  const retryHeader = field(field(response, "headers"), "retry-after");
  const retry =
    typeof retryMs === "number" && Number.isFinite(retryMs) && retryMs > 0
      ? `retry-after: ${retryMs / 1000}`
      : typeof retryHeader === "string"
        ? `retry-after: ${retryHeader}`
        : undefined;
  return [
    field(error, "type"),
    field(error, "message"),
    field(response, "body"),
    retry,
  ]
    .filter((part): part is string => typeof part === "string")
    .join("\n");
}

interface BillingEvidence {
  spent: boolean;
  conflicting: boolean;
}

/** Read a billing code from the provider's JSON body, including a wrapped error. */
function spentEventBody(error: unknown): BillingEvidence {
  const body = field(field(error, "response"), "body");
  if (typeof body !== "string") return { spent: false, conflicting: false };
  try {
    const value: unknown = JSON.parse(body);
    const detail = field(value, "error") ?? value;
    const code = field(detail, "code");
    const type = field(detail, "type");
    return {
      spent: code === SPENT_CODE || type === BILLING_ERROR,
      conflicting:
        (typeof code === "string" && code !== SPENT_CODE) ||
        (typeof type === "string" &&
          type !== BILLING_ERROR &&
          type !== SPENT_CODE),
    };
  } catch {
    return { spent: false, conflicting: false };
  }
}

/** The status an OpenCode 2.x error event reports: its refusal status, else what its type and detail say; `null` when it reports none of these. */
function eventStatus(error: unknown, spent: BillingEvidence): number | null {
  const code = field(error, "status");
  // An explicit status is authoritative, except OpenCode's successful HTTP
  // envelope around a provider refusal.
  if (typeof code === "number" && code !== 200)
    return CLASS_OF_STATUS[code] === undefined ? null : code;
  const type = field(error, "type");
  if (typeof type !== "string") return null;
  if (Object.hasOwn(OPENCODE_STATUS_OF_TYPE, type)) {
    const inferred = OPENCODE_STATUS_OF_TYPE[type];
    return inferred === 402 && spent.conflicting ? null : (inferred ?? null);
  }
  return inferProviderStatus(type, field(error, "message"), spent);
}

/** Infer a refusal for an otherwise unknown provider error type. */
function inferProviderStatus(
  type: string,
  message: unknown,
  spent: BillingEvidence,
): number | null {
  if (!type.startsWith("provider.") || OPENCODE_NON_REFUSAL_TYPES.has(type))
    return null;
  if (spent.conflicting) return null;
  if (spent.spent) return 402;
  if (typeof message !== "string") return null;
  if (ENTITLEMENT.test(message) || SPENT_MESSAGE.test(message)) return 402;
  return ALLOWANCE_SPENT.test(message) ? 429 : null;
}

interface RefusalEvidence {
  status: number;
  detail: string;
  spent: boolean;
  conflicting?: boolean;
}

/** The last OpenCode error event in `text` that reports a refusal: its status and the detail the class and the reset are read from. */
function openCodeRefusal(text: string): RefusalEvidence | null {
  let found: RefusalEvidence | null = null;
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.includes('"error"')) continue;
    let event: unknown;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (field(event, "type") !== "error") continue;
    const error = field(event, "error");
    const body = spentEventBody(error);
    const status = eventStatus(error, body);
    if (status !== null)
      found = { status, detail: eventDetail(error), ...body };
  }
  return found;
}

/** The last status in `text` this reading knows a class for; `null` when none is. */
function reportedStatus(
  text: string,
  harness: string | undefined,
): number | null {
  let found: number | null = null;
  for (const match of text.matchAll(STATUS_PATTERN)) {
    const apiErrorFormat = match[1] !== undefined;
    if (
      harness !== undefined &&
      (harness === "opencode" ||
        (apiErrorFormat && !harness.startsWith("cla")) ||
        (!apiErrorFormat && !harness.startsWith("co")))
    )
      continue;
    const status = Number(match[1] ?? match[2]);
    if (CLASS_OF_STATUS[status] !== undefined) found = status;
  }
  return found;
}

/** A duration as providers write it (`20s`, `1m30s`, `1.5s`, `6ms`, `2h`), in milliseconds; `null` when it does not read. */
function durationMs(text: string): number | null {
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)];
  if (parts.length === 0 || parts.map((p) => p[0]).join("") !== text)
    return null;
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 } as const;
  return parts.reduce(
    (total, p) => total + Number(p[1]) * unit[p[2] as keyof typeof unit],
    0,
  );
}

/** The reset a rate limit's answer names, and the clause it was read from; `null` when it names none that reads. */
function namedReset(
  text: string,
  observedMs: number,
): { atMs: number; clause: string } | null {
  const seconds =
    /\bretry[-_ ]after["']?\s*[:=]?\s*["']?(\d+(?:\.\d+)?)\s*(?:s|sec|secs|seconds?)?\b/i.exec(
      text,
    );
  if (seconds !== null)
    return {
      atMs: observedMs + Number(seconds[1]) * 1_000,
      clause: `retry after ${seconds[1]}s`,
    };
  const again = /\btry again in\s+((?:\d+(?:\.\d+)?(?:ms|h|m|s))+)/i.exec(text);
  const wait = again === null ? null : durationMs(again[1] as string);
  if (again !== null && wait !== null)
    return { atMs: observedMs + wait, clause: `try again in ${again[1]}` };
  const at =
    /\bresets?\s+at\s+(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))/i.exec(
      text,
    );
  if (at === null) return null;
  const atMs = parseMs(at[1] as string);
  return Number.isFinite(atMs) ? { atMs, clause: `resets at ${at[1]}` } : null;
}

function refusalEvidence(
  text: string,
  status: number | null,
  harness: string | undefined,
): RefusalEvidence | null {
  const known = status !== null && CLASS_OF_STATUS[status] !== undefined;
  const printed = known ? status : reportedStatus(text, harness);
  if (printed !== null) return { status: printed, detail: text, spent: false };
  return harness === undefined || harness === "opencode"
    ? openCodeRefusal(text)
    : null;
}

/**
 * The refusal `text` reports, read at `observedMs`; `status` is the one a
 * structured record carries, which outranks any status in the text. When the
 * emitting harness is known, read only its error format. Return `null` when
 * the output reports none of these classes.
 */
export function classifyProviderRefusal(
  text: string,
  observedMs: number,
  status: number | null = null,
  harness?: string,
): ProviderRefusal | null {
  const evidence = refusalEvidence(text, status, harness);
  if (evidence === null) return null;
  const { status: reported, detail, spent, conflicting } = evidence;
  let refusalClass = CLASS_OF_STATUS[reported] as ProviderRefusalClass;
  if (
    refusalClass === "rate-limited" &&
    conflicting !== true &&
    (spent ||
      SPENT_MESSAGE.test(detail) ||
      /\binsufficient_quota\b/i.test(detail))
  )
    refusalClass = "too-costly";
  const reset =
    refusalClass === "rate-limited" ? namedReset(detail, observedMs) : null;
  const believed = reset !== null && reset.atMs > observedMs ? reset : null;
  return {
    class: refusalClass,
    status: reported,
    resetAtMs:
      believed === null
        ? null
        : Math.min(believed.atMs, observedMs + LONGEST_NAMED_WAIT_MS),
    evidence: `the provider answered ${reported} (${refusalClass})${believed === null ? "" : `, ${believed.clause}`}`,
  };
}
