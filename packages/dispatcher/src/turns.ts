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
