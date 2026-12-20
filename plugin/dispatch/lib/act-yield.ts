/**
 * The act lock's short critical sections. A tick decides under the act lock
 * (`tick.lock`): which launches its accounts, opens and the host's load
 * admit, and the records and reservations that hold what it admitted. The
 * runtime calls that can run for minutes, a workspace's open (up to
 * `workspace_timeout`) and a launch, run outside it, so another tick acts
 * meanwhile instead of waiting out `ACT_LOCK_WAIT_MS` and ending as held.
 *
 * Before the act lock is given up, what the slow call acts for is on disk:
 * a launch's record before its `launch` call (`callLaunch`), and the slot
 * of a launch admitted ahead of its open as a reservation
 * (`act-reservations.ts`). A tick that holds the act lock meanwhile counts
 * both. Once the call is over the tick takes the act lock again, removes
 * its reservation and reads the launch records and reservations other
 * ticks wrote meanwhile (`refreshApply`): their slots and their load are
 * counted against this tick's own admission, and a reservation since gone
 * gives its slot back. A reservation that cannot be written keeps the open
 * under the act lock, as every open ran before.
 *
 * While its launch's call runs, the tick also lends the observe locks of
 * the repositories still waiting for their turn (`TickLending`), so a tick
 * for one of them reads and acts on it rather than finding it held. The
 * tick takes each back before the act lock; a repository another tick holds
 * then, or one another tick launched for meanwhile, is left to that tick
 * for the rest of this one.
 */
import { randomUUID } from "node:crypto";
import { Defect } from "../../shared/outcome.ts";
import { log } from "../../shared/log.ts";
import { currentMs } from "../../shared/time.ts";
import { failureText } from "./text.ts";
import type { Lock } from "../receipts.ts";
import { slotsOf, type Slots } from "./accounts.ts";
import { sharesAnySlot, shiftHeld, shiftRecordHeld } from "./slot-holds.ts";
import {
  liveReservations,
  type Reservation,
  reserveSlot,
  unreserveSlot,
} from "./act-reservations.ts";
import type { LoadKind } from "./dashboard-contract.ts";
import { holds } from "./launch-kind.ts";
import { type LaunchRecord, readLaunches } from "./launches.ts";
import { shiftOutstanding } from "./load.ts";
import type { ApplyState } from "./actions/launch.ts";

/** The launch admitted on an account whose record is not written yet: what a reservation holds while its workspace opens. */
export interface Admitting {
  account: string;
  kind: LoadKind;
  repo: string;
  target: string;
}

/** What a slow call is made for: the repository, and the admitted launch whose workspace it opens, if any. */
export interface YieldScope {
  /** The repository's forge slug, whose observe locks are not lent. */
  slug: string;
  admitting?: Admitting | undefined;
}

/** The observe locks a tick lends while its slow call runs. */
export interface TickLending {
  /** Give up the locks of the repositories waiting for their turn, but `slug`'s; each one's slug and its retake. */
  lend(slug: string): Lent[];
  /** The rest of a repository's act is left to the tick that took it, for `why`. */
  leave(slug: string, why: string): void;
}

/** A repository's observe locks, lent: its retake answers who holds one, or `null` once all are taken again. */
export interface Lent {
  slug: string;
  retake(): string | null;
  /** Whether another tick acted on the repository since it was lent. */
  actedOn(): boolean;
}

/** How a tick gives up and takes back its act lock. */
export interface ActYieldDeps {
  /** The act lock as the tick took it. */
  held: { release(): void };
  take: () => Lock;
  /** The tick's run id, which its reservations carry. */
  run: string;
  root: string;
  /** Until when the act lock is waited for again (epoch ms). */
  deadlineMs: number;
  aborted: () => boolean;
  lending?: TickLending;
}

/** How often the act lock is looked at again while the tick waits for it. */
const RETAKE_POLL_MS = 250;

/** The act lock, given up around a slow call and taken back after it. */
export interface ActYield {
  outside<T>(
    state: ApplyState,
    scope: YieldScope,
    slow: () => Promise<T>,
  ): Promise<T>;
  /** Give up the act lock the tick holds now. */
  release(): void;
  /** Why the act lock could not be taken back, once it could not; the tick acts on nothing after it. */
  lost(): string | null;
  /** Stop the tick, as a defect, once the act lock could not be taken back. */
  check(): void;
  /** Whether the tick lends observe locks now: only while its launches run in turns. */
  lend(on: boolean): void;
}

/** Run `slow` outside the act lock where the tick gives it up; under it otherwise. */
export function slowly<T>(
  state: ApplyState,
  scope: YieldScope,
  slow: () => Promise<T>,
): Promise<T> {
  return state.actYield === undefined
    ? slow()
    : state.actYield.outside(state, scope, slow);
}

/** The reservation a slow call needs before the act lock is given up: none, the one written, or `unwritten` when it could not be. */
function reserveFor(
  deps: ActYieldDeps,
  scope: YieldScope,
): Reservation | null | "unwritten" {
  if (scope.admitting === undefined) return null;
  const reservation = { id: randomUUID(), run: deps.run, ...scope.admitting };
  const written = reserveSlot(deps.root, reservation);
  if (written.ok) return reservation;
  log.warn("the open runs under the act lock", {
    reason: written.failure.reason,
  });
  return "unwritten";
}

/** The lent repositories taken back, the ones another tick holds now left to it. */
function retakeLent(deps: ActYieldDeps, lent: readonly Lent[]): Lent[] {
  return lent.filter((l) => {
    const holder = l.retake();
    if (holder === null) return true;
    deps.lending?.leave(
      l.slug,
      `another tick took it while this tick's launch ran outside the act lock (${holder})`,
    );
    return false;
  });
}

/** The repositories taken back that another tick launched for or otherwise acted on meanwhile, left to it. */
function leaveChanged(
  deps: ActYieldDeps,
  back: readonly Lent[],
  changed: ReadonlySet<string>,
): void {
  for (const l of back) {
    const did = changed.has(l.slug)
      ? "launched for"
      : l.actedOn()
        ? "acted on"
        : null;
    if (did !== null)
      deps.lending?.leave(
        l.slug,
        `another tick ${did} it while this tick's launch ran outside the act lock`,
      );
  }
}

/** A slow call's answer or its failure, so the act lock is taken back before either is passed on. */
type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

export function actYield(deps: ActYieldDeps): ActYield {
  let held: { release(): void } | null = deps.held;
  let lost: string | null = null;
  let lending = false;
  const retakeAct = async (): Promise<void> => {
    for (;;) {
      const lock = deps.take();
      if (!("heldBy" in lock)) {
        held = lock;
        return;
      }
      if (currentMs() >= deps.deadlineMs || deps.aborted()) {
        lost = `the act lock could not be taken again after a launch's runtime call: ${lock.heldBy}`;
        return;
      }
      await Bun.sleep(RETAKE_POLL_MS);
    }
  };
  /** After the call: the observe locks first, then the act lock, the order every tick takes them in; then what other ticks wrote meanwhile. */
  const takeBack = async (
    state: ApplyState,
    reservation: Reservation | null,
    lent: readonly Lent[],
  ): Promise<void> => {
    try {
      const back = retakeLent(deps, lent);
      await retakeAct();
      if (lost === null)
        leaveChanged(
          deps,
          back,
          await refreshApply(state, deps.run, deps.root),
        );
    } catch (error) {
      // A lock that could not be read or written again is not held: the tick stops as if it was lost.
      lost ??= `the act lock could not be taken again after a launch's runtime call: ${failureText(error)}`;
    } finally {
      if (reservation !== null) unreserveSlot(deps.root, reservation.id);
    }
    // No launch is admitted once the act lock is lost.
    if (lost !== null) state.halted ??= lost;
  };
  const check = () => {
    if (lost !== null) throw new Defect(lost);
  };
  return {
    release: () => {
      held?.release();
      held = null;
    },
    lost: () => lost,
    check,
    lend: (on) => {
      lending = on;
    },
    async outside<T>(
      state: ApplyState,
      scope: YieldScope,
      slow: () => Promise<T>,
    ): Promise<T> {
      check();
      // Nested, or a tick that does not hold the lock now: nothing to give up.
      if (held === null) return slow();
      const reservation = reserveFor(deps, scope);
      // A slot no other tick could count keeps the open under the act lock.
      if (reservation === "unwritten") return slow();
      const lent = lending ? (deps.lending?.lend(scope.slug) ?? []) : [];
      held.release();
      held = null;
      const settled: Settled<T> = await slow().then(
        (value) => ({ ok: true, value }),
        (error: unknown) => ({ ok: false, error }),
      );
      await takeBack(state, reservation, lent);
      // Without the act lock nothing more is decided: the lost lock replaces the call's answer.
      if (lost !== null)
        throw new Defect(lost, settled.ok ? {} : { cause: settled.error });
      return settled.ok ? settled.value : Promise.reject(settled.error);
    },
  };
}

/** The kind of launch a record's slot reserves load for. */
function kindOf(record: LaunchRecord): LoadKind {
  if (record.action === "steward") return "steward";
  if (
    record.action === "pickup" ||
    record.action === "followup" ||
    record.action === "epic-accept"
  )
    return record.action;
  return "drive";
}

/** Count (`1`) or give back (`-1`) another tick's reserved slot on its account. */
function shiftReserved(
  state: ApplyState,
  reservation: Reservation,
  sign: 1 | -1,
): void {
  const slots = state.table.find((s) => s.account.name === reservation.account);
  if (slots !== undefined)
    shiftHeld(
      slots,
      reservation.kind === "drive" ? "rearm" : reservation.kind,
      sign,
    );
  if (state.load !== undefined)
    shiftOutstanding(state.load, reservation.kind, reservation.repo, sign);
}

/** Count a holding record another tick wrote on the slot of its account. */
function countRecord(state: ApplyState, record: LaunchRecord): void {
  const slots: Slots | undefined = slotsOf(state.table, record);
  if (
    slots !== undefined &&
    !sharesAnySlot(
      state.table.map((s) => s.account),
      state.records,
      state.drivers,
      record,
    )
  )
    shiftRecordHeld(slots, record, 1);
  if (state.load !== undefined)
    shiftOutstanding(state.load, kindOf(record), record.repo, 1);
}

/** Give back the slots of the counted reservations that are gone. */
function giveBackGone(
  state: ApplyState,
  foreign: Map<string, Reservation>,
  live: ReadonlySet<string>,
): void {
  for (const [id, reservation] of foreign)
    if (!live.has(id)) {
      foreign.delete(id);
      shiftReserved(state, reservation, -1);
    }
}

/**
 * The launch records and reservations other ticks wrote while this one
 * waited outside the act lock, folded into its apply state: a new holding
 * record and a new reservation take their slot and their load, a
 * reservation since gone gives its back. A record or reservation that does
 * not read stops this tick's launches, since no slot can be told free. Returns the
 * repositories (slugs) another tick launched or reserved for.
 */
export async function refreshApply(
  state: ApplyState,
  run: string,
  root: string,
): Promise<Set<string>> {
  const changed = new Set<string>();
  const read = await readLaunches(root);
  if (read.unreadable.length > 0)
    state.halted ??= `${read.unreadable.length} launch record(s) do not read since this tick began, so no slot can be told free`;
  const known = new Set(state.records.map((r) => r.record.id));
  for (const fresh of read.records) {
    if (known.has(fresh.record.id)) continue;
    state.records.push(fresh);
    changed.add(fresh.record.repo);
    if (holds(fresh.state)) countRecord(state, fresh.record);
  }
  state.foreign ??= new Map();
  const foreign = state.foreign;
  const reserved = liveReservations(root);
  const live = reserved.live.filter((r) => r.run !== run);
  if (reserved.unread.length > 0)
    state.halted ??= `the slot reservations do not read (${reserved.unread[0]}), so no slot can be told free`;
  else giveBackGone(state, foreign, new Set(live.map((r) => r.id)));
  for (const reservation of live) {
    if (foreign.has(reservation.id)) continue;
    foreign.set(reservation.id, reservation);
    shiftReserved(state, reservation, 1);
    changed.add(reservation.repo);
  }
  return changed;
}
