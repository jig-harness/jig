// Scope: the two ways the harness uses time: the wall clock, in the epoch
// milliseconds deadlines are written in, and a bound on how long it waits.
import type { Ending } from "./watch.ts";

export const now = (): number => Temporal.Now.instant().epochMilliseconds;

export const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Lets pending input and stop signals run before a synchronous step goes on. */
export const yieldInput = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

/** Stops a verification scan when the attempt's deadline or cancellation arrives. */
export type Checkpoint = () => Ending | undefined;

/** Thrown inside a scan when its checkpoint returns an ending; the scan's caller returns it. */
export class Stopped extends Error {
  readonly ending: Ending;
  constructor(ending: Ending) {
    super("stopped");
    this.ending = ending;
  }
}

/** The ending a scan was stopped with; any other error is thrown again. */
export function endingOf(error: unknown): Ending {
  if (error instanceof Stopped) return error.ending;
  throw error;
}

/** Stops the current scan when `checkpoint` returns an ending. */
export const checkPoint = (checkpoint?: Checkpoint): void => {
  const ending = checkpoint?.();
  if (ending !== undefined) throw new Stopped(ending);
};

/** The longest wait a timer takes; a later deadline is waited for in turns. */
const LONGEST = 2 ** 31 - 1;

/** What `work` resolves to, or `late` once `ms` have passed. */
export async function within<T, L>(
  ms: number,
  work: Promise<T>,
  late: L,
): Promise<T | L> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const lateness = new Promise<L>((resolve) => {
    timer = setTimeout(() => resolve(late), Math.min(Math.max(ms, 0), LONGEST));
  });
  try {
    return await Promise.race([work, lateness]);
  } finally {
    clearTimeout(timer);
  }
}
