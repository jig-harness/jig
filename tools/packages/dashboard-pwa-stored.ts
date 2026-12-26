// Scope: what Relay keeps in the browser's IndexedDB, read from Chromium by
// the dashboard browser tests, and the wait for the page's next write.
import { expect } from "bun:test";
import type { Page } from "playwright-core";

// Callbacks passed to `page.evaluate` run in Chromium, not Bun.
interface ViewRead {
  onsuccess: () => void;
  onerror: () => void;
  readonly result: unknown;
}
declare const indexedDB: {
  open(name: string): {
    onsuccess: () => void;
    onupgradeneeded: () => void;
    onerror: () => void;
    readonly error: { readonly name: string } | null;
    readonly transaction: { abort(): void } | null;
    readonly result: {
      close(): void;
      transaction(name: string): {
        objectStore(name: string): { get(key: string): ViewRead };
      };
    };
  };
};

/** Whether the page has kept a view; null when the read failed. */
export function storedViewExists(): Promise<boolean | null> {
  return new Promise((resolve) => {
    const open = indexedDB.open("jig-relay-view");
    open.onupgradeneeded = () => open.transaction?.abort();
    // No database: the upgrade a first open asks for is aborted, which is no.
    open.onerror = () =>
      resolve(open.error?.name === "AbortError" ? false : null);
    open.onsuccess = () => {
      const db = open.result;
      // A read that fails answers null: not a yes, and not the no of a
      // page that kept nothing.
      let read: ViewRead;
      try {
        read = db.transaction("head").objectStore("head").get("view");
      } catch {
        db.close();
        resolve(null);
        return;
      }
      read.onerror = () => {
        db.close();
        resolve(null);
      };
      read.onsuccess = () => {
        db.close();
        resolve(read.result !== undefined);
      };
    };
  });
}

/** Whether the kept view holds Work's active page for both mine and
 * everyone; null when the read failed. */
export function storedWorkChoices(): Promise<boolean | null> {
  return new Promise((resolve) => {
    const open = indexedDB.open("jig-relay-view");
    open.onupgradeneeded = () => open.transaction?.abort();
    // No database: the upgrade a first open asks for is aborted, which is no.
    open.onerror = () =>
      resolve(open.error?.name === "AbortError" ? false : null);
    open.onsuccess = () => {
      const db = open.result;
      let read: ViewRead;
      try {
        read = db.transaction("head").objectStore("head").get("view");
      } catch {
        db.close();
        resolve(null);
        return;
      }
      read.onerror = () => {
        db.close();
        resolve(null);
      };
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
  stored: () => Promise<boolean | null>,
): Promise<void> {
  const by = performance.now() + 30_000;
  let kept = await page.evaluate(stored);
  while (kept !== true && performance.now() < by) {
    await Bun.sleep(50);
    kept = await page.evaluate(stored);
  }
  expect(kept).toBe(true);
}
