// Scope: a document for the app's view tests, restored after each test.
import { afterEach, beforeEach } from "bun:test";
import { Window } from "happy-dom";

const names = [
  "document",
  "Node",
  "HTMLElement",
  "Event",
  "KeyboardEvent",
  "history",
  "location",
  "matchMedia",
  "scrollTo",
  "window",
] as const;

/** Put a document in the global scope. The answer takes it away again. */
export function openDocument(): () => Promise<void> {
  const originals = names.map(
    (name) =>
      [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  const window = new Window({ url: "https://relay.example" });
  for (const name of names)
    Object.defineProperty(globalThis, name, {
      configurable: true,
      value:
        name === "matchMedia" || name === "scrollTo"
          ? window[name].bind(window)
          : window[name],
    });
  return async () => {
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
    await window.happyDOM.close();
  };
}

export function useDocument(): void {
  let close: () => Promise<void>;
  beforeEach(() => {
    close = openDocument();
  });
  afterEach(() => close());
}

export async function until(
  predicate: () => boolean,
  withinMs = 500,
): Promise<void> {
  const deadline = performance.now() + withinMs;
  while (!predicate() && performance.now() < deadline) await Bun.sleep(1);
  if (!predicate()) throw new Error("The view did not settle in time");
}
