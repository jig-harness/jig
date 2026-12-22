/** Bounded Jig ownership probes inspect membership without becoming fixture workload. */
declare global {
  /** One count for every copy of this module in the process. */
  var __jigFixtureObserver: { depth: number } | undefined;
}
globalThis.__jigFixtureObserver ??= { depth: 0 };
const state = globalThis.__jigFixtureObserver;

export function fixtureObserverActive(): boolean {
  return state.depth !== 0;
}

/** Keep the exemption synchronous: unrelated launches during an awaited probe still register. */
export function fixtureObserver<T>(spawn: () => T): T {
  state.depth++;
  try {
    return spawn();
  } finally {
    state.depth--;
  }
}

export type ShellCallable = (...args: unknown[]) => unknown;

/** Wrap a Bun shell template and every configured template derived from it. */
export function wrapShellTemplate(
  shell: ShellCallable,
  onApply: () => void,
): ShellCallable {
  return new Proxy(shell, {
    apply(target, receiver, args) {
      onApply();
      return Reflect.apply(target, receiver, args);
    },
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const configured: unknown = Reflect.apply(value, target, args);
        return typeof configured === "function"
          ? wrapShellTemplate(configured as ShellCallable, onApply)
          : configured;
      };
    },
  });
}
