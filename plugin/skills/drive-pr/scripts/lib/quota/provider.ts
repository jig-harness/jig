/**
 * A provider's refusal of the pass's account, read from the same transcript
 * records the Claude adapter reads walls from (`claude.ts`), on a provider
 * account only: the dispatcher marks such a pass by the account's identity
 * in `JIG_PROVIDER_IDENTITY`. A subscription account's pass never reaches
 * this reading, so its walls classify as they always have.
 *
 * On a provider account there is no subscription notice to read: an API
 * error record (`isApiErrorMessage: true`) whose status (`apiErrorStatus`, or
 * the `API Error: <status>` its text states) is 429, 402 or 401 is the
 * provider's refusal, and its class is the block's `window`
 * (`shared/outbound/provider-refusal.ts`):
 *
 * - `rate-limited` (429) carries the reset the answer named, so `planFor`
 *   sleeps through it and the drive resumes without a person, as it does
 *   through a short window; with no named reset the drive stops, and the
 *   dispatcher holds the account for the wait its billing takes
 *   (`dispatch/lib/provider-park.ts`) before it re-arms the drive;
 * - `too-costly` (402: the credit is spent) and `unauthorized` (401) carry no
 *   reset: the drive stops and records the class in its park, which the
 *   dispatcher reads to park the account by class.
 */
import { classifyProviderRefusal } from "../../../../../shared/outbound/provider-refusal.ts";
import { PROVIDER_IDENTITY_VARIABLE } from "../identity.ts";
import type { QuotaBlock } from "./types.ts";

/** Whether the pass runs on a provider account: the dispatcher declared its identity. */
export function onProviderAccount(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return (env[PROVIDER_IDENTITY_VARIABLE] ?? "") !== "";
}

/** Whether a transcript's text can hold a wall record: a subscription's `rate_limit`, or on a provider account any API error. */
export function mayHoldWall(text: string, provider: boolean): boolean {
  return (
    text.includes('"rate_limit"') ||
    (provider && text.includes('"isApiErrorMessage"'))
  );
}

/** The text blocks of a record's message, each on one line. */
function textOf(record: Record<string, unknown>): string {
  const message = record.message;
  if (typeof message !== "object" || message === null) return "";
  const content = (message as Record<string, unknown>).content;
  if (!Array.isArray(content)) return "";
  return content
    .map((block) =>
      typeof block === "object" &&
      block !== null &&
      typeof (block as Record<string, unknown>).text === "string"
        ? ((block as Record<string, unknown>).text as string)
        : "",
    )
    .join("\n");
}

/** The status a record carries itself, where it carries one. */
function statusOf(record: Record<string, unknown>): number | null {
  return typeof record.apiErrorStatus === "number"
    ? record.apiErrorStatus
    : null;
}

/** A provider's refusal in `record`, read at `ts`; `null` when it is none. */
function refusalOf(record: Record<string, unknown>, ts: number) {
  if (record.isApiErrorMessage !== true) return null;
  return classifyProviderRefusal(textOf(record), ts, statusOf(record));
}

/**
 * Whether `record` is a wall record: the subscription wall's documented
 * shape (`error: "rate_limit"`, `isApiErrorMessage: true`,
 * `apiErrorStatus: 429`), or on a provider account an API error that is a
 * provider's refusal.
 */
export function isWallRecord(
  record: Record<string, unknown>,
  provider: boolean,
): boolean {
  if (
    record.error === "rate_limit" &&
    record.isApiErrorMessage === true &&
    record.apiErrorStatus === 429
  )
    return true;
  return provider && refusalOf(record, 0) !== null;
}

/** The block a provider's refusal in `record` at `ts` reports, read from `path`; `null` off a provider account or for no refusal. */
export function providerBlockOf(
  record: Record<string, unknown>,
  ts: number,
  path: string,
  vendor: string,
  provider: boolean,
): QuotaBlock | null {
  if (!provider) return null;
  const refusal = refusalOf(record, ts);
  if (refusal === null) return null;
  return {
    vendor,
    window: refusal.class,
    resetAt:
      refusal.resetAtMs === null
        ? null
        : Temporal.Instant.fromEpochMilliseconds(refusal.resetAtMs),
    observedAt: Temporal.Instant.fromEpochMilliseconds(ts),
    evidence: refusal.evidence,
    source: path,
  };
}
