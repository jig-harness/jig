// Scope: who takes the Hub's one writer next. Requests take it in the order in
// which they came, except those with a deadline of seconds: a lease renewal
// that waited behind a burst of deliveries would come too late.
import { AsyncLocalStorage } from "node:async_hooks";

const urgent = new AsyncLocalStorage<true>();

/** What `run` writes goes before what has no such deadline. */
export const writeFirst = <T>(run: () => T): T => urgent.run(true, run);

/** Run what a decision sets off later, which has no such deadline itself. */
export const inNoHurry = <T>(run: () => T): T => urgent.exit(run);

/** Whether this runs in `writeFirst`. */
export const isUrgent = (): boolean => urgent.getStore() === true;

/** One turn at a time. `take` gives the function that ends the turn. */
export function writerTurns() {
  const first: (() => void)[] = [];
  const others: (() => void)[] = [];
  let taken = false;

  function end() {
    const next = first.shift() ?? others.shift();
    if (next) next();
    else taken = false;
  }

  return async function take(): Promise<() => void> {
    if (taken) {
      const turn = Promise.withResolvers<void>();
      (isUrgent() ? first : others).push(turn.resolve);
      await turn.promise;
    }
    taken = true;
    return end;
  };
}
