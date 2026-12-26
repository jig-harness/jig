// Scope: what Relay keeps in the browser's IndexedDB, read from Chromium by
// the dashboard browser tests, and the wait for the page's next write.
import { expect } from "bun:test";
import type { Page } from "playwright-core";

// Callbacks passed to `page.evaluate` run in Chromium, not Bun.
interface ViewRead {
  onsuccess: () => void;
  readonly result: unknown;
}
declare const indexedDB: {
  open(name: string): {
    onsuccess: () => void;
    onupgradeneeded: () => void;
    onerror: () => void;
    readonly transaction: { abort(): void } | null;
    readonly result: {
      close(): void;
      transaction(name: string): {
        objectStore(name: string): { get(key: string): ViewRead };
      };
    };
  };
};

/** Whether the page has kept a view. */
export function storedViewExists(): Promise<boolean> {
  return new Promise((resolve) => {
    const open = indexedDB.open("jig-relay-view");
    open.onupgradeneeded = () => open.transaction?.abort();
    open.onerror = () => resolve(false);
    open.onsuccess = () => {
      const db = open.result;
      const read = db.transaction("head").objectStore("head").get("view");
      read.onsuccess = () => {
        db.close();
        resolve(read.result !== undefined);
      };
    };
  });
}

/** Whether the kept view holds Work's active page for both mine and everyone. */
export function storedWorkChoices(): Promise<boolean> {
  return new Promise((resolve) => {
    const open = indexedDB.open("jig-relay-view");
    open.onupgradeneeded = () => open.transaction?.abort();
    open.onerror = () => resolve(false);
    open.onsuccess = () => {
      const db = open.result;
      const read = db.transaction("head").objectStore("head").get("view");
      read.onsuccess = () => {
        db.close();
        const head = read.result as
          | {
              work?: { pages: { group: string; scope: string }[] };
            }
          | undefined;
        const pages = head?.work?.pages ?? [];
        resolve(
          ["mine", "everyone"].every((scope) =>
            pages.some(
              (page) => page.group === "active" && page.scope === scope,
            ),
          ),
        );
      };
    };
  });
}

/** `waitForFunction` takes the promise of such a read for a yes, so ask here.
 * The page writes what it keeps at most every 10 seconds; the wait allows
 * three of those. */
export async function untilStored(
  page: Page,
  stored: () => Promise<boolean>,
): Promise<void> {
  const by = Date.now() + 30_000;
  while (Date.now() < by && !(await page.evaluate(stored))) await Bun.sleep(50);
  expect(await page.evaluate(stored)).toBe(true);
}
