/**
 * A refused sign-in at a pass's startup, read from the same transcript
 * records the Claude adapter reads walls from (`claude.ts`), on any account:
 * an expired or revoked login stops a pass before it can do anything, and no
 * retry on that account can do better until a person signs it in again.
 * Only a refusal before the pass's first model turn counts (`isWorkLine`):
 * the turns that end the startup are this invocation's own — a resumed
 * session's earlier turns do not (`workLineOfThisPass`). One that comes
 * later stopped a pass that may have changed the tree, which stays an
 * ordinary failed pass whose stop settles what it left. The block's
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
import { basename, dirname } from "node:path";
import { signInPhrase } from "../../../../shared/sign-in-phrase.ts";
import { parseMs } from "../../../../../../../plugin/shared/time.ts";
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

/**
 * Whether a transcript line is one of the pass's own model turns: an
 * assistant record that is not an API error. The first one ends the pass's
 * startup. Claude Code writes each record as one compact JSON line, so a
 * nested quotation of these keys is escaped and never matches.
 */
export function isWorkLine(line: string): boolean {
  return (
    line.includes('"type":"assistant"') &&
    !line.includes('"isApiErrorMessage":true')
  );
}

/**
 * Whether a work line was written at or after `sinceMs`, the cutoff for
 * the pass's spawn. A deliberately resumed session appends to a transcript
 * that carries the EARLIER invocation's turns too, and one of those must not
 * read as this pass's work: without the timestamp check, a pass refused
 * before its own first turn counts the earlier invocation's turns and its
 * startup refusal is misread as an after-work refusal — charging the repair
 * and losing the park. A line whose timestamp cannot be read cannot be
 * attributed to an invocation either way and counts as work, as does a
 * timestamp rounded to an ambiguous spawn second (`spawnSecondMs`): the direction
 * that degrades to an ordinary pass failure rather than releasing a repair
 * pass uncharged on evidence it cannot attribute, the same fail-closed side
 * every other attribution check in this module takes.
 */
export function workLineOfThisPass(
  line: string,
  sinceMs: number,
  spawnSecondMs?: number,
): boolean {
  const at = /"timestamp":"([^"]+)"/.exec(line);
  const raw = at?.[1];
  if (raw === undefined) return true;
  const ts = parseMs(raw);
  return !Number.isFinite(ts) || ts >= sinceMs || ts === spawnSecondMs;
}

/**
 * Whether a transcript at `path` is a subagent's, under the pass's
 * `<session>/subagents/`: a pass starts one only after its own first model
 * turn, so nothing read there is at the pass's startup.
 */
export function afterStartup(path: string): boolean {
  return basename(dirname(path)) === "subagents";
}

/** Whether a transcript's text can hold a refused sign-in: the cheap reject before parsing. */
export function mayHoldSignIn(text: string): boolean {
  return text.includes('"isApiErrorMessage"');
}

/** Whether `record` is an API error record that reports a refused sign-in. */
export function isSignInRecord(record: Record<string, unknown>): boolean {
  return signInEvidence(record) !== null;
}

/**
 * `block`, marked for a refused sign-in or credential with whether it came
 * at the pass's startup: no model turn before it (`worked` false).
 */
export function markStartup(block: QuotaBlock, worked: boolean): QuotaBlock {
  return block.window === "unauthorized"
    ? { ...block, atStartup: !worked }
    : block;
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
