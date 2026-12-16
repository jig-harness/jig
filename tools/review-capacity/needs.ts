/**
 * Needs as waits. The tick logs a `need-opened` row when a need first
 * appears on its line and a `need-closed` row, timed at the first tick it
 * was absent from, once it has been absent from two lines in a row; the
 * close row's key is the open row's with its first word changed, and its
 * `durationMs` is how long the need was open. A close row whose open row
 * lies before the rows given still gives the open time; an open row with no
 * close row is a wait still open when the rows end.
 *
 * A need that closes and reopens on the same work for the same cause soon
 * after is one wait that flickered, not two: within `reopenMs` the second
 * joins the first and the reopening is counted.
 */
import type { NeedCause } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import type { ClosedBy, Episode, Family, Interval } from "./episodes.ts";
import { lastStarting } from "./intervals.ts";
import type { TimedRow } from "./rows.ts";

/**
 * Causes that wait on a person to keep the host running (a provider, an
 * account, a quota, storage, a red base branch) rather than to decide on,
 * answer or review work. They are reported, never counted as review.
 */
export const OPERATIONS_CAUSES = [
  "no-allowed-provider",
  "red-base",
  "shared-account-quota",
  "tracker-unreachable",
  "account-sign-in",
  "account-credential-command",
  "account-startup",
  "account-credit",
  "low-quota",
  "calls-failing",
  "probe-floor",
  "state-storage",
  "dispatch-local-settings",
] as const satisfies readonly NeedCause[];

const OPERATIONS: ReadonlySet<string> = new Set(OPERATIONS_CAUSES);

/** Who a close row says settled a need. */
const SETTLERS: ReadonlySet<string> = new Set([
  "person",
  "tick",
  "steward",
  "facts",
]);

interface Half {
  repo: string;
  target: string;
  cause: string;
  openMs: number;
  closeMs: number | null;
  closedBy: ClosedBy | null;
}

/** A need's identity in its keys: what follows `need-opened ` or `need-closed `. */
function identity(key: string): string {
  return key.slice(key.indexOf(" ") + 1);
}

/** The cause in a need key: `<repo> <target> <cause> <opened at>`, the target possibly two words. */
function causeOf(id: string): string {
  const words = id.split(" ");
  return words.length >= 4 ? (words.at(-2) as string) : "unknown";
}

function settler(reason: string): ClosedBy {
  const by = reason.slice(0, Math.max(0, reason.indexOf(": ")));
  return SETTLERS.has(by) ? (by as ClosedBy) : "unrecorded";
}

function fromOpen(row: TimedRow, id: string): Half {
  return {
    repo: row.repo,
    target: row.target,
    cause: causeOf(id),
    openMs: row.ms,
    closeMs: null,
    closedBy: null,
  };
}

function withClose(half: Half | undefined, row: TimedRow, id: string): Half {
  const lived = row.kind === "event" ? (row.durationMs ?? 0) : 0;
  const base = half ?? { ...fromOpen(row, id), openMs: row.ms - lived };
  return { ...base, closeMs: row.ms, closedBy: settler(row.reason) };
}

/** Each need's open and close, joined by identity. */
function halves(rows: readonly TimedRow[]): Half[] {
  const byId = new Map<string, Half>();
  for (const row of rows) {
    if (row.kind !== "event") continue;
    const id = identity(row.key);
    if (row.event === "need-opened" && !byId.has(id))
      byId.set(id, fromOpen(row, id));
    else if (row.event === "need-closed")
      byId.set(id, withClose(byId.get(id), row, id));
  }
  return [...byId.values()];
}

function episodeOf(half: Half): Episode {
  const family: Family = OPERATIONS.has(half.cause) ? "operations" : "review";
  return {
    source: "need",
    ...half,
    family,
    earliestOpenMs: half.openMs,
    closeBounded: false,
    reopens: 0,
  };
}

/** Whether `next` reopens `last`'s need soon enough to be the same wait. */
function continues(last: Episode, next: Episode, reopenMs: number): boolean {
  return (
    last.repo === next.repo &&
    last.target === next.target &&
    last.cause === next.cause &&
    last.closeMs !== null &&
    next.openMs - last.closeMs <= reopenMs
  );
}

/** Every need in `rows` as a wait, flickers joined. */
export function needEpisodes(
  rows: readonly TimedRow[],
  reopenMs: number,
): Episode[] {
  const sorted = halves(rows)
    .map(episodeOf)
    .sort(
      (a, b) =>
        a.repo.localeCompare(b.repo) ||
        a.target.localeCompare(b.target) ||
        a.cause.localeCompare(b.cause) ||
        a.openMs - b.openMs,
    );
  const out: Episode[] = [];
  for (const next of sorted) {
    const last = out.at(-1);
    if (last !== undefined && continues(last, next, reopenMs)) {
      last.closeMs = next.closeMs;
      last.closedBy = next.closedBy;
      last.reopens += 1;
    } else out.push(next);
  }
  return out;
}

/** Within this of a stretch's first row, a need was opened by the tick that began the stretch. */
const SAME_TICK_MS = 60_000;

/**
 * The earliest a need opened at `openMs` may have begun, given the
 * stretches the rows are observed in: when the tick that began a stretch
 * opened it, it may have begun anywhere in the gap before (back to the end
 * of the stretch before, or without limit before the first).
 */
function earliestStart(
  openMs: number,
  observed: readonly Interval[],
): number | null {
  const at = lastStarting(observed, openMs);
  const stretch = observed[at];
  if (stretch === undefined) return null;
  if (openMs >= stretch.toMs) return stretch.toMs;
  if (openMs - stretch.fromMs > SAME_TICK_MS) return openMs;
  return observed[at - 1]?.toMs ?? null;
}

/** Each need with the earliest it may have begun, from the stretches the rows are observed in. */
export function boundNeedStarts(
  episodes: readonly Episode[],
  observed: readonly Interval[],
): Episode[] {
  return episodes.map((episode) =>
    episode.source === "need"
      ? { ...episode, earliestOpenMs: earliestStart(episode.openMs, observed) }
      : episode,
  );
}
