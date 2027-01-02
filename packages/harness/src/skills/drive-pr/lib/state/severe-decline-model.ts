/**
 * The severe findings a drive declined, and those it still owes a ruling on:
 * one entry per finding in the drive state and its ledger, optional in both
 * (absent in a state or ledger written before it).
 *
 *  - `owed`: a decline was refused because no ruling that counts is recorded
 *    (`decline-ruling.ts`). It keeps the pass count of its first refusal.
 *  - `pending`: the decline was admitted and delivery is still unconfirmed.
 *  - `declined`: the decline was delivered. The ready comment lists it with
 *    who ruled (`severe-declines-section.ts`).
 */
import { isRecord } from "../../../../../../../plugin/shared/guards.ts";
import type { DriveState } from "./schema.ts";

/** The outcomes that decline a finding and may need a ruling. */
export type DeclineOutcome = "rejected" | "wont-fix";

export function isDeclineOutcome(value: unknown): value is DeclineOutcome {
  return value === "rejected" || value === "wont-fix";
}

/** `edited`: another login changed the finding's text, so its words are no longer its reviewer's. */
const SEVERITIES = ["blocker", "high", "edited", "unknown"] as const;
export type RecordedSeverity = (typeof SEVERITIES)[number];

/** Who ruled: the review arbiter, the calling session in its place, or a person. */
export type RuledBy = "arbiter" | "session" | "person";

export interface SevereDecline {
  /** The thread's node id, or the summary-only finding's fingerprint. */
  key: string;
  kind: "thread" | "finding";
  /** The finding's permalink; empty when none could be read. */
  url: string;
  severity: RecordedSeverity;
  outcome: DeclineOutcome;
  status: "owed" | "pending" | "declined";
  /** Present on a declined blocker or high finding. */
  ruledBy?: RuledBy;
  /** Where the person who decided said so. */
  answerUrl?: string;
  /** On an owed entry: the decline posted earlier, which still stands on the pull request. */
  posted?: DeclineOutcome;
  round: number;
  /** The pass count when the entry was first written. */
  attempts: number;
  attemptsHead: string;
  at: string;
}

const isText = (v: unknown): v is string => typeof v === "string";
const oneOf =
  (...values: readonly unknown[]) =>
  (v: unknown): boolean =>
    values.includes(v);
const isCount = (v: unknown): boolean => Number.isInteger(v) && Number(v) >= 0;

const FIELDS: Record<string, (v: unknown) => boolean> = {
  key: (v) => isText(v) && v !== "" && !/[\n\r]/.test(v),
  kind: oneOf("thread", "finding"),
  url: isText,
  severity: oneOf(...SEVERITIES),
  outcome: isDeclineOutcome,
  status: oneOf("owed", "pending", "declined"),
  ruledBy: oneOf(undefined, "arbiter", "session", "person"),
  answerUrl: (v) => v === undefined || isText(v),
  posted: (v) => v === undefined || isDeclineOutcome(v),
  round: isCount,
  attempts: isCount,
  attemptsHead: isText,
  at: isText,
};

function isSevereDecline(v: unknown): boolean {
  return (
    isRecord(v) &&
    Object.entries(FIELDS).every(([name, check]) => check(v[name]))
  );
}

/** Absent, or a list of well-formed entries. */
export function isOptionalSevereDeclines(v: unknown): boolean {
  return v === undefined || (Array.isArray(v) && v.every(isSevereDecline));
}

/** `s` without an entry for any of `keys`; `s` itself when it holds none. */
export function withoutSevereDeclines(
  s: DriveState,
  keys: readonly string[],
): DriveState {
  const entries = s.severeDeclines ?? [];
  const kept = entries.filter((e) => !keys.includes(e.key));
  return kept.length === entries.length ? s : { ...s, severeDeclines: kept };
}

/** `s` with nothing owed on `key`; a decline that was posted on it still stands. */
export function settledSevereDecline(s: DriveState, key: string): DriveState {
  const entry = (s.severeDeclines ?? []).find((e) => e.key === key);
  if (entry === undefined || entry.status === "declined") return s;
  const rest = withoutSevereDeclines(s, [key]);
  const { posted, ...kept } = entry;
  return posted === undefined
    ? rest
    : {
        ...rest,
        severeDeclines: [
          ...(rest.severeDeclines ?? []),
          { ...kept, status: "declined", outcome: posted },
        ],
      };
}

/** What a refused second try keeps of the decline that stands: its outcome and who ruled. */
const standing = (
  { ruledBy, answerUrl }: SevereDecline,
  posted: DeclineOutcome,
) => ({
  posted,
  ...(ruledBy === undefined ? {} : { ruledBy }),
  ...(answerUrl === undefined ? {} : { answerUrl }),
});

/**
 * `s` with `entry` in place of its key's earlier one. A finding refused
 * again keeps the pass count of its first refusal, and a decline recorded
 * again without a link keeps the link it had.
 */
export function withSevereDecline(
  s: DriveState,
  entry: Omit<SevereDecline, "round" | "attempts" | "attemptsHead" | "at">,
  at: string,
): DriveState {
  const earlier = (s.severeDeclines ?? []).find((e) => e.key === entry.key);
  const posted =
    earlier?.status === "declined" ? earlier.outcome : earlier?.posted;
  const counted =
    earlier?.status === "owed" && entry.status === "owed" ? earlier : s;
  return {
    ...s,
    severeDeclines: [
      ...(s.severeDeclines ?? []).filter((e) => e.key !== entry.key),
      {
        ...entry,
        ...(entry.status === "owed" && earlier !== undefined && posted
          ? standing(earlier, posted)
          : {}),
        url: entry.url === "" ? (earlier?.url ?? "") : entry.url,
        round: s.rounds,
        attempts: counted.attempts,
        attemptsHead: counted.attemptsHead,
        at,
      },
    ],
  };
}
