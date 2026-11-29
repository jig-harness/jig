/**
 * A model provider's refusal, as a harness's program reports it, read as one
 * of the closed failure classes (design/outbound-calls.md § Model providers).
 * Jig sends no model request itself, so it reads what the program printed or
 * wrote to its transcript: `API Error: 429 …` from Claude Code, `last status:
 * 402 Payment Required` from Codex, or the status a transcript record
 * carries.
 *
 * - **402 is `too-costly`**: the account's credit is spent; waiting does not
 *   clear it. So is a 429 whose answer says the quota or the credit is spent
 *   (`insufficient_quota`), which some providers send for an empty balance.
 * - **429 is `rate-limited`**, with the reset its answer names
 *   (`Retry-After`, `try again in 20s`, `resets at <time>`), else none.
 * - **401 is `unauthorized`**: the credential is missing, expired or refused.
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

/** The shortest wait after a rate limit whose answer named no reset: the library's. */
export const PROVIDER_RETRY_MS = 60_000;

/** The longest named wait believed: a reset further out is read as none named. */
const LONGEST_NAMED_WAIT_MS = 24 * 3_600_000;

const STATUS_PATTERNS: readonly RegExp[] = [
  /\b(?:API Error|status(?: code)?|last status|unexpected status|HTTP(?:\/\d(?:\.\d)?)?)\s*:?\s*(\d{3})\b/gi,
  /\b(\d{3})\s+(?:Too Many Requests|Payment Required|Unauthorized)\b/gi,
];

const CLASS_OF_STATUS: Readonly<Record<number, ProviderRefusalClass>> = {
  401: "unauthorized",
  402: "too-costly",
  429: "rate-limited",
};

/** A 429 that says the credit or the quota is spent, not that requests come too fast. */
const SPENT =
  /insufficient[_ ]quota|exceeded your current quota|insufficient (?:credits|balance|funds)|credit balance is too low/i;

/** The last status in `text` this reading knows a class for; `null` when none is. */
function reportedStatus(text: string): number | null {
  let found: { at: number; status: number } | null = null;
  for (const pattern of STATUS_PATTERNS)
    for (const match of text.matchAll(pattern)) {
      const status = Number(match[1]);
      if (CLASS_OF_STATUS[status] === undefined) continue;
      const at = match.index ?? 0;
      if (found === null || at >= found.at) found = { at, status };
    }
  return found?.status ?? null;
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

/**
 * The refusal `text` reports, read at `observedMs`; `status` is the one a
 * structured record carries, which outranks any status in the text. `null`
 * when it reports none of these classes.
 */
export function classifyProviderRefusal(
  text: string,
  observedMs: number,
  status: number | null = null,
): ProviderRefusal | null {
  const reported =
    status !== null && CLASS_OF_STATUS[status] !== undefined
      ? status
      : reportedStatus(text);
  if (reported === null) return null;
  let refusalClass = CLASS_OF_STATUS[reported] as ProviderRefusalClass;
  if (refusalClass === "rate-limited" && SPENT.test(text))
    refusalClass = "too-costly";
  const reset =
    refusalClass === "rate-limited" ? namedReset(text, observedMs) : null;
  const believed =
    reset !== null &&
    reset.atMs > observedMs &&
    reset.atMs - observedMs <= LONGEST_NAMED_WAIT_MS
      ? reset
      : null;
  return {
    class: refusalClass,
    status: reported,
    resetAtMs: believed?.atMs ?? null,
    evidence: `the provider answered ${reported} (${refusalClass})${believed === null ? "" : `, ${believed.clause}`}`,
  };
}

/** When a refusal read at `observedMs` lets the account send again: the reset it named, else the library's shortest wait. */
export function refusalClearsAtMs(
  refusal: Pick<ProviderRefusal, "resetAtMs">,
  observedMs: number,
): number {
  return refusal.resetAtMs ?? observedMs + PROVIDER_RETRY_MS;
}
