// Scope: the two ways the harness uses time: the wall clock, in the epoch
// milliseconds deadlines are written in, and a bound on how long it waits.

export const now = (): number => Temporal.Now.instant().epochMilliseconds;

export const pause = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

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
