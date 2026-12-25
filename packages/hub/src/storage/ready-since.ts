// Scope: since when a pull request has been ready to merge without a break. The
// record of each governed read carries it on, so a reader needs no history.
import { sql } from "drizzle-orm/sql";
import { MERGES_NOW, type PullJudgment } from "../core/pull-readiness.ts";
import { first, type Queries } from "./connection.ts";
import { blockingControls } from "./controls-in-force.ts";
import type { SourceItemRef } from "./source-model.ts";
import { workIdOf } from "./work-id.ts";

export interface ReadySince {
  readonly headSha: string;
  readonly sinceMs: number;
}

interface Read {
  readonly headSha: string | undefined;
  readonly observedAtMs: number;
  readonly isOpen: boolean;
  /** The read saw it aimed at another branch than it was opened for. */
  readonly baseChanged: boolean;
  readonly verdict: PullJudgment;
  readonly mergeState: string | null;
}

/** What a stored read says, where it has the expected form. */
function readySinceIn(
  body: Readonly<Record<string, unknown>> | undefined,
): ReadySince | undefined {
  const { headSha, sinceMs } = (body?.ready ?? {}) as Partial<ReadySince>;
  return typeof headSha === "string" && Number.isSafeInteger(sinceMs)
    ? { headSha, sinceMs: Number(sinceMs) }
    : undefined;
}

/** The wait that a stored read leaves to one that saw this base. */
export const waitOnBase = (
  body: Readonly<Record<string, unknown>> | undefined,
  baseRef: string | undefined,
): ReadySince | undefined =>
  body?.baseRef === baseRef ? readySinceIn(body) : undefined;

/** The wait of the head that the item shows now. */
export function waitFacts(
  body: Readonly<Record<string, unknown>>,
  item: { readonly headSha: string | null },
): { readonly readySinceMs?: number } {
  const ready = readySinceIn(body);
  return ready && ready.headSha === item.headSha
    ? { readySinceMs: ready.sinceMs }
    : {};
}

/** Facts that a read could not see say nothing against the pull request. A
 * merge state in which GitHub holds it back does, in a partial read too. */
const isUnblocked = ({ verdict, mergeState }: Read) =>
  verdict.reasons.every((reason) => reason === "evidence") &&
  (mergeState === null ||
    mergeState === "UNKNOWN" ||
    MERGES_NOW.has(mergeState));

/** Whether a hold, a stop or a running attempt of the Hub is in the way. */
function isHeldHere(db: Queries, ref: SourceItemRef, nowMs: number): boolean {
  const workId = workIdOf(ref);
  if (workId === undefined) return true;
  const target = first<{ target: string }>(
    db,
    sql`SELECT target FROM work_order WHERE p='work' AND work_id=${workId}`,
  )?.target;
  return (
    !!first(
      db,
      sql`SELECT 1 FROM attempt WHERE p='work' AND work_id=${workId} AND terminal IS NULL LIMIT 1`,
    ) || blockingControls(db, workId, target ?? workId, nowMs).length > 0
  );
}

/** Since when it is ready, given what the read before this one recorded. A new
 * head, another base, a blocker or a hold starts the wait again. */
export function readySince(
  db: Queries,
  ref: SourceItemRef,
  before: ReadySince | undefined,
  read: Read,
): ReadySince | undefined {
  const { headSha, observedAtMs, isOpen, baseChanged, verdict } = read;
  if (!isOpen || !isUnblocked(read)) return undefined;
  const kept =
    before &&
    !baseChanged &&
    (headSha === undefined || headSha === before.headSha)
      ? before
      : undefined;
  const isReady = verdict.reasons.length === 0 && headSha !== undefined;
  if (!isReady && !kept) return undefined;
  if (isHeldHere(db, ref, observedAtMs)) return undefined;
  return kept ?? (isReady ? { headSha, sinceMs: observedAtMs } : undefined);
}
