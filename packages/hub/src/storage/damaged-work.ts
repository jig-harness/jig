// Scope: which work items the lists of this Hub can't read, so that each is told
// of once and not at every read of a page.

export interface UnreadableWork {
  readonly workId: string;
  /** Its newest attempt, if it has one. */
  readonly attempt?: number;
  /** True once a read succeeds again. */
  readonly readable: boolean;
}

export type DamagedWork = ReturnType<typeof damagedWork>;

export function damagedWork(tell?: (found: UnreadableWork) => void) {
  const known = new Map<
    string,
    { readonly by: string; readonly attempt?: number }
  >();
  return {
    found(by: string, workId: string, attempt?: number) {
      const last = known.get(workId);
      if (last && last.attempt === attempt) return;
      const named = attempt === undefined ? {} : { attempt };
      known.set(workId, { by, ...named });
      tell?.({ workId, ...named, readable: false });
    },
    /** Another kind of read may not need the damaged record, so only the kind
     * that found it can say that it is gone. */
    read(by: string, workId: string) {
      const last = known.size ? known.get(workId) : undefined;
      if (last?.by !== by) return;
      known.delete(workId);
      const { by: _by, ...named } = last;
      tell?.({ workId, ...named, readable: true });
    },
  };
}
