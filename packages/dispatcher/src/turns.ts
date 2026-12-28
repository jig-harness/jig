// Scope: one thing at a time on what several attempts share, such as the clone
// of a repository.

/** Runs each call for a key after the earlier ones for it have ended. */
export function takeTurns() {
  const last = new Map<string, Promise<unknown>>();
  return <T>(key: string, run: () => Promise<T>): Promise<T> => {
    const next = (last.get(key) ?? Promise.resolve()).then(run);
    const ended: Promise<unknown> = next
      .catch(() => undefined)
      .finally(() => {
        if (last.get(key) === ended) last.delete(key);
      });
    last.set(key, ended);
    return next;
  };
}

/** Turns of which at most `most` run at once; the others wait in the order
 * they came, those that go `ahead` before the rest. A turn ends when it is
 * disposed. One whose signal aborts before its turn leaves the line with the
 * signal's reason. */
export function atMost(most: number) {
  let running = 0;
  const ahead: Array<() => void> = [];
  const rest: Array<() => void> = [];
  const turn = (): Disposable => {
    let isOver = false;
    return {
      [Symbol.dispose]() {
        if (isOver) return;
        isOver = true;
        // The next one in the line takes this turn's place.
        const next = ahead.shift() ?? rest.shift();
        if (next) next();
        else running -= 1;
      },
    };
  };
  return (signal: AbortSignal, goesAhead = false): Promise<Disposable> => {
    if (signal.aborted) return Promise.reject(signal.reason);
    if (running < most) {
      running += 1;
      return Promise.resolve(turn());
    }
    const line = goesAhead ? ahead : rest;
    const { promise, resolve, reject } = Promise.withResolvers<Disposable>();
    const given = () => {
      signal.removeEventListener("abort", left);
      resolve(turn());
    };
    const left = () => {
      line.splice(line.indexOf(given), 1);
      reject(signal.reason);
    };
    signal.addEventListener("abort", left, { once: true });
    line.push(given);
    return promise;
  };
}
