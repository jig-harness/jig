/**
 * A refused sign-in, read from the same transcript records the Claude
 * adapter reads walls from (`claude.ts`), on any account: an expired or
 * revoked login stops a pass before it can do anything, and no retry on that
 * account can do better until a person signs it in again. The block's
 * window is `unauthorized`, which `planFor` never sleeps through: the drive
 * parks (`QUOTA_PARKED`) with the class in its park, so a re-arm on another
 * account may take the pull request at once and the dispatcher holds the
 * account until its sign-in works.
 *
 * The record is an API error record (`isApiErrorMessage: true`) whose
 * `error` is `authentication_failed`, or whose text opens on one of the
 * recognised sign-in phrases (`shared/sign-in-phrase.ts`). Only the phrase,
 * or the error code, is kept as evidence, never the rest of the vendor's
 * message.
 */
import { signInPhrase } from "../../../../../shared/sign-in-phrase.ts";
import { textOf } from "./record-text.ts";
import type { QuotaBlock } from "./types.ts";

const AUTHENTICATION_FAILED = "authentication_failed";

/** The recognised evidence of a refused sign-in in `record`, or `null`. */
function signInEvidence(record: Record<string, unknown>): string | null {
  if (record.isApiErrorMessage !== true) return null;
  const phrase = signInPhrase(textOf(record));
  if (phrase !== undefined) return phrase;
  return record.error === AUTHENTICATION_FAILED ? AUTHENTICATION_FAILED : null;
}

/** Whether a transcript's text can hold a refused sign-in: the cheap reject before parsing. */
export function mayHoldSignIn(text: string): boolean {
  return text.includes('"isApiErrorMessage"');
}

/** Whether `record` is an API error record that reports a refused sign-in. */
export function isSignInRecord(record: Record<string, unknown>): boolean {
  return signInEvidence(record) !== null;
}

/** The block a refused sign-in in `record` at `ts` reports, read from `path`; `null` for any other record. */
export function signInBlockOf(
  record: Record<string, unknown>,
  ts: number,
  path: string,
  vendor: string,
): QuotaBlock | null {
  const evidence = signInEvidence(record);
  if (evidence === null) return null;
  return {
    vendor,
    window: "unauthorized",
    resetAt: null,
    observedAt: Temporal.Instant.fromEpochMilliseconds(ts),
    evidence: `the account's sign-in was refused (${evidence})`,
    source: path,
  };
}
