// Scope: who takes the Hub's one writer next. Everything takes it in the order
// in which it came, with one exception: a lease renewal that waited behind a
// burst of deliveries would come too late, so it passes them. Nothing passes a
// decision that could change what somebody may do.
import { AsyncLocalStorage } from "node:async_hooks";

const urgent = new AsyncLocalStorage<true>();

/** What `run` writes may pass harmless turns, if it is harmless itself. */
export const writeFirst = <T>(run: () => T): T => urgent.run(true, run);

/** Run what a decision sets off later, which has no such deadline itself. */
export const inNoHurry = <T>(run: () => T): T => urgent.exit(run);

/** Whether this runs in `writeFirst`. */
export const isUrgent = (): boolean => urgent.getStore() === true;

export type WriterTurns = ReturnType<typeof writerTurns>;

interface Waiting {
  readonly start: () => void;
  readonly harmless: boolean;
  readonly urgent: boolean;
}

/** One turn at a time.
 *
 * A turn is a barrier unless its caller says that it is harmless: that it
 * changes nobody's rights, and decides nothing that depends on what waits
 * before it. A barrier keeps its place, and nothing that came later passes it.
 * Only a harmless turn in `writeFirst` passes others, and only harmless ones. */
export function writerTurns() {
  const line: Waiting[] = [];
  let taken = false;
  let barriers = 0;

  function end() {
    const next = line.shift();
    if (next) next.start();
    else taken = false;
  }

  return {
    /** Gives the function that ends the turn. */
    async take(harmless = false): Promise<() => void> {
      if (!harmless) barriers += 1;
      if (taken) {
        const turn = Promise.withResolvers<void>();
        const urgent = harmless && isUrgent();
        let place = line.length;
        const passes = (ahead: Waiting | undefined) =>
          urgent && ahead?.harmless === true && !ahead.urgent;
        while (passes(line[place - 1])) place -= 1;
        line.splice(place, 0, { start: turn.resolve, harmless, urgent });
        await turn.promise;
      }
      taken = true;
      return end;
    },
    /** How many barriers came so far. What joins others that wait already may
     * do so only while this stays the same, or it would pass a barrier. */
    barriers: () => barriers,
  };
}
