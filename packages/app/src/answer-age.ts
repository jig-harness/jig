// Scope: how long ago the Hub made an answer. The Hub's stamp alone does not
// say: the two clocks differ, a slow link holds an answer back, and a device
// that slept gets one from before its sleep.
import type { CommittedView } from "./viewer-state.ts";
import { deviceNow } from "./wall-time.ts";

/** When a question went out, by the page's own clock, which stands still while
 * the device sleeps, and by the device's. */
export interface Asked {
  readonly mark: number;
  readonly wall: number;
}

interface Stamped {
  readonly serverTimeMs: number;
}
export type Made = Required<Pick<CommittedView, "serverTimeMs" | "madeAtMs">>;

/** An answer the Hub made this short a while ago brings the rows up to date. */
const LAG_MS = 10_000;
/** Recheck the clock once per long poll while the feed keeps answering old. */
const RECALIBRATE_MS = 30_000;

/** Whether rows made at `madeAtMs` are the Hub's newest. */
export function isFresh(madeAtMs: number): boolean {
  return deviceNow() - madeAtMs <= LAG_MS;
}

/**
 * Dates each answer. The Hub's clock is at least as far on as its answers
 * since hello show; every hello starts that comparison anew, so nothing one
 * answer or one shift of a clock did to it outlives an exchange.
 */
export class AnswerAge {
  /** The Hub's clock less the page's, as the quickest answer showed it. */
  #lead = Number.NEGATIVE_INFINITY;
  #calibratedAt = 0;

  ask(): Asked {
    return { mark: performance.now(), wall: deviceNow() };
  }

  /** Forgets what earlier answers showed; hello is the first anew. */
  restart(hello: Stamped, asked: Asked): void {
    this.#lead = Number.NEGATIVE_INFINITY;
    this.#calibratedAt = performance.now();
    this.date(hello, asked);
  }

  canReuseGrant(failures: number): boolean {
    return (
      failures > 0 && performance.now() - this.#calibratedAt < RECALIBRATE_MS
    );
  }

  /** When the Hub made an answer that came now: `madeAtMs` is the earliest it
   * can have been, by the device's clock. An answer may have spent its whole
   * time on the way, unless the Hub `held` it back until it had news. A sleep
   * in between counts in full, whoever notices it first. */
  date({ serverTimeMs }: Stamped, asked: Asked, held = false): Made {
    const { mark, wall } = this.ask();
    this.#lead = Math.max(this.#lead, serverTimeMs - mark);
    const took = mark - asked.mark;
    const asleep = Math.max(0, wall - asked.wall - took);
    const late = mark + this.#lead - serverTimeMs;
    const madeAtMs = wall - Math.max(late, held ? 0 : took) - asleep;
    return { serverTimeMs, madeAtMs };
  }
}
