// Scope: since when an open pull waits for its checks or for its base, over all
// the places that say so. Each of them begins anew with another commit or
// another run of a check, and a wait can move from one to the other. The read
// that ends the last of them leaves one record of the whole stretch.
import type { Queries } from "./connection.ts";
import {
  type EndedReason,
  goesOn,
  keepEndedWait,
  type OpenWait,
} from "./ended-waits.ts";
import { fields } from "./measurement/model.ts";
import { unreadSince } from "./readiness-attempt.ts";
import { PULL_READINESS } from "./round-waits.ts";
import { latestEvent } from "./source-events.ts";
import type { SourceItemRef, TrustedRead } from "./source-model.ts";
import { endStandingWait, standingStretch } from "./standing-waits.ts";

export type PullReason = Exclude<EndedReason, "place">;
export type PullWaits = Partial<Record<PullReason, OpenWait>>;

/** What a pull waited for until a read, and when that read looked. */
export interface WaitsBefore {
  readonly open: PullWaits;
  readonly atMs: number;
  /** The read got all pages, so it can tell what the pull waits for now. */
  readonly isWhole: boolean;
}

const REASONS: readonly PullReason[] = ["checks", "base-red"];

const isTime = (value: unknown): value is number =>
  Number.isSafeInteger(value) && Number(value) >= 0;

/** What the last read left of one wait. One that can't be read is not known. */
function carried(value: unknown, spokeUntilMs: number): OpenWait | undefined {
  const { sinceMs, untilMs = spokeUntilMs } = fields(value) ?? {};
  return isTime(sinceMs) && isTime(untilMs) ? { sinceMs, untilMs } : undefined;
}

/** What this pull waits for, as the last read and the standing wait say it. */
function pullWaits(db: Queries, ref: SourceItemRef): PullWaits {
  const read = latestEvent(db, ref.partition, PULL_READINESS, ref.item);
  if (!read) return {};
  const { expiresAtMs } = read.body;
  const spokeUntilMs = Math.min(
    isTime(expiresAtMs) ? expiresAtMs : read.occurredAtMs,
    unreadSince(db, ref, read.occurredAtMs) ?? Infinity,
  );
  const waits: PullWaits = {};
  const stored = fields(read.body.openWaits);
  for (const reason of REASONS) {
    const wait = carried(stored?.[reason], spokeUntilMs);
    if (wait) waits[reason] = wait;
  }
  const standing = standingStretch(db, ref);
  if (standing) {
    const { reason, sinceMs } = standing;
    const other = waits[reason];
    waits[reason] = {
      sinceMs: Math.min(sinceMs, other?.sinceMs ?? sinceMs),
      untilMs: other?.untilMs ?? spokeUntilMs,
    };
  }
  return waits;
}

/** What the pull waited for until this read. A pull that is over waits for
 * nothing, also when not all of it was read. A state that the read doesn't name
 * is not known, so it ends nothing. */
export function waitsBefore(
  db: Queries,
  ref: SourceItemRef,
  {
    state = "open",
    observedAtMs,
  }: Extract<TrustedRead, { kind: "forge" }>["observation"],
  isWhole: boolean,
): WaitsBefore {
  const open = pullWaits(db, ref);
  if (state !== "open") endStandingWait(db, ref);
  return { open, atMs: observedAtMs, isWhole };
}

/** What a read says of the wait for checks. */
export interface ChecksRead {
  /** Undefined when the read can't tell. */
  readonly awaited: boolean | undefined;
  /** The read before found the same: the runs and their states, and also the
   * review comments, the reviewer and the answer on conflicts. */
  readonly isUnchanged: boolean;
}

/** What a read carries on, for its body. One that can't tell keeps all, with
 * how long each was known. */
export function carriedWaits(
  before: PullWaits,
  { awaited, isUnchanged }: ChecksRead,
  atMs: number,
): { readonly openWaits?: object } {
  if (awaited === undefined)
    return Object.keys(before).length ? { openWaits: before } : {};
  if (!awaited) return {};
  const { checks } = before;
  const isSame = goesOn(checks, atMs) || (checks && isUnchanged);
  return {
    openWaits: { checks: { sinceMs: isSame ? checks.sinceMs : atMs } },
  };
}

/** Keep each wait that stood before this read and doesn't go on after it. */
export function endPullWaits(
  tx: Queries,
  ref: SourceItemRef,
  { open: before, atMs }: WaitsBefore,
): void {
  const ending = REASONS.filter((reason) => before[reason]);
  if (!ending.length) return;
  const after = pullWaits(tx, ref);
  for (const reason of ending) {
    const wait = before[reason];
    if (wait && after[reason]?.sinceMs !== wait.sinceMs)
      keepEndedWait(
        tx,
        { partition: ref.partition, entity: ref.item },
        reason,
        wait,
        atMs,
      );
  }
}
