// Scope: page helpers for the staggered dashboard browser tests: build and
// reload waits, the cached opening, feed cycling and the release clock's
// counters, which the test's init script keeps on the page.
import { strict as assert } from "node:assert";
import type { BrowserWindow } from "happy-dom";
import type { Page } from "playwright-core";
import type { openServeProxy } from "./dashboard-pwa-fixture.ts";

declare const document: BrowserWindow["document"];

export async function waitForBuild(
  page: Page,
  expected: string,
): Promise<void> {
  await page.waitForFunction(
    (name) =>
      document.documentElement.getAttribute("data-device-build") === name,
    expected,
  );
  await page.waitForLoadState("domcontentloaded");
}

export function dashboardLoads(page: Page, origin: string): () => number {
  let loads = 0;
  // The Work choice updates the address fragment without loading a document.
  page.on("domcontentloaded", () => {
    const { origin: loadedOrigin, pathname } = new URL(page.url());
    if (loadedOrigin === origin && pathname === "/") loads += 1;
  });
  return () => loads;
}

export interface TestPage {
  advanceReleaseTime(ms: number): number;
  advanceToNextReleaseLook(): void;
  readControllerBuild(): Promise<string | undefined>;
  staggeredReleaseNow(): number;
}

export async function advanceReleaseTime(
  page: Page,
  ms: number,
): Promise<number> {
  return await page.evaluate(
    (elapsed) =>
      (globalThis as typeof globalThis & TestPage).advanceReleaseTime(elapsed),
    ms,
  );
}

export async function waitForLooks(page: Page, count: number): Promise<void> {
  await page.waitForFunction(
    (expected) =>
      Number(document.documentElement.dataset.workerLooks ?? 0) >= expected,
    count,
  );
}

export async function waitForScheduledLook(page: Page): Promise<void> {
  await page.locator("html[data-release-timer]").waitFor({ state: "attached" });
}

export async function openCachedPage(
  page: Page,
  origin: string,
  expectedBuild: string,
): Promise<void> {
  await page.goto("about:blank");
  const response = await page.goto(`${origin}/`, {
    waitUntil: "domcontentloaded",
  });
  assert(response?.fromServiceWorker());
  await waitForBuild(page, expectedBuild);
  await page.waitForLoadState("load");
}

export async function cycleFeed(
  page: Page,
  proxy: Awaited<ReturnType<typeof openServeProxy>>,
  setFeed: (socket: string) => void,
  nextSocket: string,
): Promise<void> {
  setFeed("");
  proxy.closeFeed();
  await page.getByText("Live", { exact: true }).waitFor({ state: "hidden" });
  setFeed(nextSocket);
  await page.getByText("Live", { exact: true }).waitFor();
}

export function instrumentStaggeredRelay(app: string): string {
  // Let the release policy see simulated time while the feed and its wake
  // detector keep the real clock. The fixture updates the integrity hashes.
  const adopter =
    /^\/\/ packages\/app\/src\/sw-register\.ts\n[\s\S]+?(?=^\/\/ \S+\.ts\n)/m;
  assert.match(app, adopter);
  // Mark the visit as pending before it queues for the push lock.
  const visit = /\boneAtATime\(\(\) => this\.#visit\(\)\)/;
  assert.match(app, visit);
  return app
    .replace(
      visit,
      (call) =>
        `(document.documentElement.dataset.pushVisitsOpen =
      String(Number(document.documentElement.dataset.pushVisitsOpen ?? 0) + 1),
    ${call}.finally(() => {
      const { dataset } = document.documentElement;
      dataset.pushVisitsOpen = String(Number(dataset.pushVisitsOpen) - 1);
    }))`,
    )
    .replace(adopter, (code) => {
      assert.match(code, /\bdeviceNow\(\)/);
      return code.replaceAll(
        "deviceNow()",
        "(globalThis.staggeredReleaseNow?.() ?? deviceNow())",
      );
    });
}
