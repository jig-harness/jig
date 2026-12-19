// Scope: a document for the app's view tests, restored after each test.
import { afterEach, beforeEach } from "bun:test";
import { Window } from "happy-dom";

export function useDocument(): void {
  let window: Window;
  const names = [
    "document",
    "Node",
    "HTMLElement",
    "Event",
    "location",
  ] as const;
  const originals = names.map(
    (name) =>
      [name, Object.getOwnPropertyDescriptor(globalThis, name)] as const,
  );
  beforeEach(() => {
    window = new Window({ url: "https://relay.example" });
    for (const name of names)
      Object.defineProperty(globalThis, name, {
        configurable: true,
        value: window[name],
      });
  });
  afterEach(async () => {
    for (const [name, original] of originals) {
      if (original) Object.defineProperty(globalThis, name, original);
      else Reflect.deleteProperty(globalThis, name);
    }
    await window.happyDOM.close();
  });
}

export async function until(predicate: () => boolean): Promise<void> {
  const deadline = performance.now() + 500;
  while (!predicate() && performance.now() < deadline) await Bun.sleep(1);
  if (!predicate()) throw new Error("The view did not settle in time");
}
