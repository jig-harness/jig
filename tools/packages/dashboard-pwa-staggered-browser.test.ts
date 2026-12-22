// Scope: real Chromium and WebKit verification of staggered dashboard releases
// where the Hub feed and asset front disagree: Hub ahead of front, front ahead
// of Hub, front never catching up, and workers switched off in two steps.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserWindow } from "happy-dom";
import {
  type Browser,
  type BrowserContext,
  chromium,
  devices,
  type Page,
  webkit,
} from "playwright-core";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { buildPackage } from "./build-package.ts";
import {
  browserLaunchOptions,
  type BrowserNavigator,
  changedRelay,
  newPwaPage,
  openRelayStack,
  openServeProxy,
  relayBuildName,
  webkitExecutable,
} from "./dashboard-pwa-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { prepareProtocol } from "./hub-server-install.ts";

declare const document: BrowserWindow["document"];
declare const caches: { keys(): Promise<string[]> };

const ROOT = join(import.meta.dirname, "../..");
const REQUIRE_WEBKIT = process.env.JIG_REQUIRE_WEBKIT === "1";

let builtDir = "";
let baseRelay: ReturnType<typeof loadRelay>;

beforeAll(async () => {
  await prepareProtocol();
  builtDir = mkdtempSync(join(tmpdir(), "jig-pwa-staggered-"));
  const { digest } = await buildPackage(ROOT, "packages/app", builtDir);
  baseRelay = loadRelay(builtDir, digest);
}, 120_000);

afterAll(() => {
  if (builtDir) rmSync(builtDir, { recursive: true, force: true });
});

async function waitForActiveWorker(page: Page): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const active = await page.evaluate(
      async () =>
        (await (navigator as unknown as BrowserNavigator).serviceWorker.ready)
          .active?.state === "activated",
    );
    if (active) return;
    await Bun.sleep(50);
  }
  throw new Error("Timed out waiting for active service worker");
}

async function waitForBuild(
  page: Page,
  expected: string,
  timeout = 25_000,
): Promise<void> {
  await page.waitForFunction(
    (name) =>
      document.documentElement.getAttribute("data-device-build") === name,
    expected,
    { timeout },
  );
}

async function waitForCondition(
  check: () => boolean,
  label: string,
  timeout = 25_000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(50);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function waitForWorkerRemoved(
  page: Page,
  timeout = 25_000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const state = await page.evaluate(async () => ({
        deviceBuild: document.documentElement.hasAttribute("data-device-build"),
        regs: (
          await (
            navigator as unknown as BrowserNavigator
          ).serviceWorker.getRegistrations()
        ).length,
        caches: (await caches.keys()).length,
      }));
      if (!state.deviceBuild && state.regs === 0 && state.caches === 0) return;
    } catch {
      // Reload navigation can briefly interrupt evaluate; retry until deadline.
    }
    await Bun.sleep(100);
  }
  throw new Error(
    "Timed out waiting for worker registration and caches to clear",
  );
}

async function openCachedPage(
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

async function cycleFeed(
  page: Page,
  proxy: Awaited<ReturnType<typeof openServeProxy>>,
  setFeed: (socket: string) => void,
  nextSocket: string,
): Promise<void> {
  setFeed("");
  proxy.closeFeed();
  await page
    .getByText("Live", { exact: true })
    .waitFor({ state: "hidden", timeout: 10_000 });
  setFeed(nextSocket);
  await page.getByText("Live", { exact: true }).waitFor({ timeout: 20_000 });
}

/**
 * 1. Hub ahead of the front by longer than the first look:
 * Feed announces build B while assets still serve A. After the first `/sw.js`
 * look completes with old build A, assets catch up to B while the feed stays
 * Live. The idle tab looks again on the staggered timer and adopts B once; a
 * busy tab with an open dialog stays on A with its dialog intact.
 */
async function runHubAheadOfFront(
  browser: Browser,
  intermediate = false,
): Promise<void> {
  const context: BrowserContext = await browser.newContext(
    devices["iPhone 13"],
  );
  using scratchA = enrollmentScratch({ realTime: true });
  using scratchB = enrollmentScratch({ realTime: true });
  using scratchMiddle = enrollmentScratch({ realTime: true });
  let middle: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let stackA: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let stackB: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let assetsSocket = "";
  let feedSocket = "";
  let swScriptRequests = 0;
  const proxy = await openServeProxy(
    () => assetsSocket,
    () => feedSocket,
    () => true,
    (path, headers) => {
      if (path === "/sw.js" && headers["service-worker"] === "script") {
        swScriptRequests += 1;
      }
    },
  );
  try {
    const startBuild = relayBuildName(baseRelay);
    const nextRelay = changedRelay(
      baseRelay,
      'document.body.dataset.relayVersion = "staggered-updated";',
    );
    const nextBuild = relayBuildName(nextRelay);

    stackA = await openRelayStack(scratchA, proxy.origin, baseRelay, true);
    stackB = await openRelayStack(scratchB, proxy.origin, nextRelay, true);
    const middleRelay = changedRelay(
      baseRelay,
      'document.body.dataset.relayVersion = "intermediate";',
    );
    if (intermediate) {
      middle = await openRelayStack(scratchMiddle, proxy.origin, middleRelay);
    }
    assetsSocket = stackA.assets.socketPath;
    feedSocket = stackA.feed.socketPath;

    const idlePage = await newPwaPage(context);
    const busyPage = await newPwaPage(context);
    let idleLoads = 0;
    idlePage.on("domcontentloaded", () => {
      idleLoads += 1;
    });

    await idlePage.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
    await idlePage
      .getByText("Live", { exact: true })
      .waitFor({ timeout: 20_000 });
    await waitForActiveWorker(idlePage);

    await busyPage.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
    await waitForBuild(busyPage, startBuild);
    await busyPage
      .getByText("Live", { exact: true })
      .waitFor({ timeout: 20_000 });
    await busyPage.evaluate(() => {
      const dialog = document.createElement("dialog");
      dialog.setAttribute("open", "");
      dialog.id = "busy-guard";
      document.body.append(dialog);
    });

    // Drop both feed and assets, reopen idle tab from cache during outage,
    // and let the browser's post-navigation soft-update check fail offline.
    assetsSocket = "";
    feedSocket = "";
    proxy.closeFeed();
    await openCachedPage(idlePage, proxy.origin, startBuild);
    await Bun.sleep(2_500);

    // Restore feed from Hub B while assets still serve A.
    const loadsBefore = idleLoads;
    swScriptRequests = 0;
    assetsSocket = middle?.assets.socketPath ?? stackA.assets.socketPath;
    feedSocket = stackB.feed.socketPath;
    await idlePage
      .getByText("Live", { exact: true })
      .waitFor({ timeout: 20_000 });
    await waitForCondition(
      () => swScriptRequests >= 1,
      "first /sw.js look while front serves old build",
      15_000,
    );
    // Keep front behind Hub strictly longer than the first look.
    if (intermediate) {
      await idlePage.waitForFunction(
        async (build) => {
          const channel = new MessageChannel();
          const reply = new Promise((resolve) => {
            channel.port1.onmessage = ({ data }) => resolve(data);
            setTimeout(() => resolve(undefined), 250);
          });
          (
            navigator as unknown as BrowserNavigator
          ).serviceWorker.controller?.postMessage({ type: "JIG_SW_BUILD" }, [
            channel.port2,
          ]);
          try {
            return (
              ((await reply) as { build?: string } | undefined)?.build === build
            );
          } finally {
            channel.port1.close();
          }
        },
        relayBuildName(middleRelay),
        { timeout: 10_000 },
      );
    } else {
      await Bun.sleep(2_000);
    }
    const scriptsBeforeCatchup = swScriptRequests;
    expect(
      await idlePage.evaluate(() =>
        document.documentElement.getAttribute("data-device-build"),
      ),
    ).toBe(startBuild);
    expect(idleLoads).toBe(loadsBefore);

    // Assets catch up to B while the feed stays Live (no feed interruption).
    assetsSocket = stackB.assets.socketPath;
    await waitForBuild(idlePage, nextBuild, 25_000);
    await idlePage
      .getByText("Live", { exact: true })
      .waitFor({ timeout: 20_000 });
    expect(
      await idlePage.locator("body").getAttribute("data-relay-version"),
    ).toBe("staggered-updated");
    expect(idleLoads - loadsBefore).toBe(1);
    expect(swScriptRequests).toBeGreaterThan(scriptsBeforeCatchup);
    expect(swScriptRequests).toBeLessThanOrEqual(5);

    // Never reload a second time for the same named build.
    await Bun.sleep(1_500);
    expect(idleLoads - loadsBefore).toBe(1);

    // Busy tab returned to Live without reloading or losing its open dialog.
    await busyPage
      .getByText("Live", { exact: true })
      .waitFor({ timeout: 20_000 });
    expect(
      await busyPage.evaluate(() => ({
        build: document.documentElement.getAttribute("data-device-build"),
        dialogOpen: document.querySelector("#busy-guard")?.hasAttribute("open"),
      })),
    ).toEqual({ build: startBuild, dialogOpen: true });
  } finally {
    await context.close();
    middle?.close();
    await middle?.stopHub();
    stackA?.close();
    stackB?.close();
    await stackA?.stopHub();
    await stackB?.stopHub();
    proxy.close();
  }
}

/**
 * 2. Front ahead of the Hub:
 * Assets switch to build B while the Hub feed still announces A. The page
 * stays quietly on A with zero `/sw.js` requests and zero reloads until the
 * Hub also switches to B, then adopts B in one reload.
 */
async function runFrontAheadOfHub(browser: Browser): Promise<void> {
  const context: BrowserContext = await browser.newContext(
    devices["iPhone 13"],
  );
  using scratchA = enrollmentScratch({ realTime: true });
  using scratchB = enrollmentScratch({ realTime: true });
  let stackA: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let stackB: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let assetsSocket = "";
  let feedSocket = "";
  let swRequests = 0;
  let headerless = false;
  let swScriptRequests = 0;
  const proxy = await openServeProxy(
    () => assetsSocket,
    () => feedSocket,
    () => true,
    (path, headers) => {
      if (path === "/sw.js") {
        swRequests += 1;
        if (headers["service-worker"] === "script") swScriptRequests += 1;
      }
    },
    { omitBuildHeader: () => headerless },
  );
  try {
    const startBuild = relayBuildName(baseRelay);
    const nextRelay = changedRelay(
      baseRelay,
      'document.body.dataset.relayVersion = "front-ahead";',
    );
    const nextBuild = relayBuildName(nextRelay);

    stackA = await openRelayStack(scratchA, proxy.origin, baseRelay, true);
    stackB = await openRelayStack(scratchB, proxy.origin, nextRelay, true);
    assetsSocket = stackA.assets.socketPath;
    feedSocket = stackA.feed.socketPath;

    const page = await newPwaPage(context);
    let loads = 0;
    page.on("domcontentloaded", () => {
      loads += 1;
    });

    await page.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
    await page.getByText("Live", { exact: true }).waitFor({ timeout: 20_000 });
    await waitForActiveWorker(page);
    await openCachedPage(page, proxy.origin, startBuild);
    await page.getByText("Live", { exact: true }).waitFor({ timeout: 20_000 });
    await page.waitForLoadState("load");
    // Let Chromium's ~1.6 s post-navigation soft-update check settle.
    await Bun.sleep(2_500);

    // Assets move ahead to B while feed still announces A.
    const loadsBefore = loads;
    swRequests = 0;
    swScriptRequests = 0;
    assetsSocket = stackB.assets.socketPath;
    await cycleFeed(
      page,
      proxy,
      (s) => {
        feedSocket = s;
      },
      stackA.feed.socketPath,
    );
    await Bun.sleep(1_500);
    expect(
      await page.evaluate(() =>
        document.documentElement.getAttribute("data-device-build"),
      ),
    ).toBe(startBuild);
    expect(swRequests).toBe(0);
    expect(loads).toBe(loadsBefore);

    // Now Hub catches up to B: the page checks once and adopts B in one reload.
    await cycleFeed(
      page,
      proxy,
      (s) => {
        feedSocket = s;
      },
      stackB.feed.socketPath,
    );
    await waitForBuild(page, nextBuild, 20_000);
    await page.getByText("Live", { exact: true }).waitFor({ timeout: 20_000 });
    expect(await page.locator("body").getAttribute("data-relay-version")).toBe(
      "front-ahead",
    );
    expect(loads - loadsBefore).toBe(1);
    expect(swScriptRequests).toBeGreaterThanOrEqual(1);
    expect(swScriptRequests).toBeLessThanOrEqual(2);

    // Roll back across a sustained outage to a hub without a build header.
    const loadsBeforeRollback = loads;
    feedSocket = "";
    proxy.closeFeed();
    await page
      .getByText("Live", { exact: true })
      .waitFor({ state: "hidden", timeout: 10_000 });
    await Bun.sleep(6_000);
    headerless = true;
    assetsSocket = stackA.assets.socketPath;
    feedSocket = stackA.feed.socketPath;
    await waitForBuild(page, startBuild);
    await page.getByText("Live", { exact: true }).waitFor({ timeout: 20_000 });
    expect(loads).toBe(loadsBeforeRollback + 1);
  } finally {
    await context.close();
    stackA?.close();
    stackB?.close();
    await stackA?.stopHub();
    await stackB?.stopHub();
    proxy.close();
  }
}

/**
 * 3. Front catches up after the first series ends:
 * The open page stays on A until the next return to Live starts a new series.
 */
async function runFrontCatchesUpAfterExhaustion(
  browser: Browser,
): Promise<void> {
  const context: BrowserContext = await browser.newContext(
    devices["iPhone 13"],
  );
  using scratchA = enrollmentScratch({ realTime: true });
  using scratchB = enrollmentScratch({ realTime: true });
  let stackA: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let stackB: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let assetsSocket = "";
  let feedSocket = "";
  let swScriptRequests = 0;
  const proxy = await openServeProxy(
    () => assetsSocket,
    () => feedSocket,
    () => true,
    (path, headers) => {
      if (path === "/sw.js" && headers["service-worker"] === "script") {
        swScriptRequests += 1;
      }
    },
  );
  try {
    const startBuild = relayBuildName(baseRelay);
    const nextRelay = changedRelay(
      baseRelay,
      'document.body.dataset.relayVersion = "never-served";',
    );

    stackA = await openRelayStack(scratchA, proxy.origin, baseRelay, true);
    stackB = await openRelayStack(scratchB, proxy.origin, nextRelay, true);
    assetsSocket = stackA.assets.socketPath;
    feedSocket = stackA.feed.socketPath;

    const page = await newPwaPage(context);
    let loads = 0;
    page.on("domcontentloaded", () => {
      loads += 1;
    });

    await page.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
    await page.getByText("Live", { exact: true }).waitFor({ timeout: 20_000 });
    await waitForActiveWorker(page);

    // Keep the installed page open so a browser's own navigation update
    // cannot add requests to the page's four recovery looks.
    await page.waitForFunction(() =>
      Boolean(
        (navigator as unknown as BrowserNavigator).serviceWorker.controller,
      ),
    );
    const loadsBefore = loads;
    swScriptRequests = 0;
    await cycleFeed(
      page,
      proxy,
      (socket) => {
        feedSocket = socket;
      },
      stackB.feed.socketPath,
    );

    // Look 1 immediately on Live.
    await waitForCondition(() => swScriptRequests === 1, "look 1", 15_000);
    const look1At = Date.now();

    // Look 2 on the first growing staggered timer (~15 s) while staying Live.
    await waitForCondition(() => swScriptRequests === 2, "look 2", 22_000);
    expect(Date.now() - look1At).toBeGreaterThanOrEqual(12_000);

    // Wait past the 10 s cooldown: next timer is 1 min, so zero extra timed
    // looks occur in the meantime.
    await Bun.sleep(10_500);
    expect(swScriptRequests).toBe(2);

    // Look 3 pulled forward by a later return to Live.
    await cycleFeed(
      page,
      proxy,
      (s) => {
        feedSocket = s;
      },
      stackB.feed.socketPath,
    );
    await waitForCondition(() => swScriptRequests === 3, "look 3", 10_000);

    // Look 4 pulled forward by another return to Live past cooldown.
    await Bun.sleep(10_500);
    await cycleFeed(
      page,
      proxy,
      (s) => {
        feedSocket = s;
      },
      stackB.feed.socketPath,
    );
    await waitForCondition(() => swScriptRequests === 4, "look 4", 10_000);

    // The series ends while Live. A front that catches up afterward needs a fresh Live transition.
    await Bun.sleep(10_500);
    assetsSocket = stackB.assets.socketPath;
    await Bun.sleep(1_500);
    expect(swScriptRequests).toBe(4);
    expect(loads).toBe(loadsBefore);
    expect(
      await page.evaluate(() =>
        document.documentElement.getAttribute("data-dashboard-build"),
      ),
    ).toBe(startBuild);
    await cycleFeed(
      page,
      proxy,
      (socket) => {
        feedSocket = socket;
      },
      stackB.feed.socketPath,
    );
    await waitForBuild(page, relayBuildName(nextRelay));
    expect(loads).toBe(loadsBefore + 1);
  } finally {
    await context.close();
    stackA?.close();
    stackB?.close();
    await stackA?.stopHub();
    await stackB?.stopHub();
    proxy.close();
  }
}

/**
 * 4. Workers switched off in two steps:
 * Hub announces `off` while assets still serve an enabled `/sw.js`. After the
 * first sync sees the enabled worker, assets switch to `off` while the feed
 * stays Live. The timed retry unregisters the worker, clears caches, and
 * reloads the idle tab once; a tab with unsaved text is not reloaded.
 */
async function runWorkerOffTwoSteps(browser: Browser): Promise<void> {
  const context: BrowserContext = await browser.newContext(
    devices["iPhone 13"],
  );
  using scratchOn = enrollmentScratch({ realTime: true });
  using scratchOff = enrollmentScratch({ realTime: true });
  let stackOn: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let stackOff: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let assetsSocket = "";
  let feedSocket = "";
  let swRequests = 0;
  const proxy = await openServeProxy(
    () => assetsSocket,
    () => feedSocket,
    () => true,
    (path) => {
      if (path === "/sw.js") swRequests += 1;
    },
  );
  try {
    const startBuild = relayBuildName(baseRelay);
    stackOn = await openRelayStack(scratchOn, proxy.origin, baseRelay, true);
    stackOff = await openRelayStack(scratchOff, proxy.origin, baseRelay, false);
    assetsSocket = stackOn.assets.socketPath;
    feedSocket = stackOn.feed.socketPath;

    const idlePage = await newPwaPage(context);
    const busyPage = await newPwaPage(context);
    let idleLoads = 0;
    idlePage.on("domcontentloaded", () => {
      idleLoads += 1;
    });

    await idlePage.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
    await idlePage
      .getByText("Live", { exact: true })
      .waitFor({ timeout: 20_000 });
    await waitForActiveWorker(idlePage);

    await busyPage.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
    await waitForBuild(busyPage, startBuild);
    await busyPage
      .getByText("Live", { exact: true })
      .waitFor({ timeout: 20_000 });
    await busyPage.evaluate(() => {
      const area = document.createElement("textarea");
      area.id = "draft-guard";
      area.defaultValue = "";
      area.value = "unsaved note";
      document.body.append(area);
    });

    // Reopen idle tab from cache during outage and let the browser's
    // post-navigation soft-update check fail offline before restoring assets.
    assetsSocket = "";
    feedSocket = "";
    proxy.closeFeed();
    await openCachedPage(idlePage, proxy.origin, startBuild);
    await Bun.sleep(2_500);

    // Step 1: feed announces `off` while assets still serve enabled `/sw.js`.
    const loadsBefore = idleLoads;
    swRequests = 0;
    assetsSocket = stackOn.assets.socketPath;
    feedSocket = stackOff.feed.socketPath;
    await idlePage
      .getByText("Live", { exact: true })
      .waitFor({ timeout: 20_000 });
    await waitForCondition(
      () => swRequests >= 1,
      "first /sw.js sync while worker is still enabled on front",
      15_000,
    );
    await Bun.sleep(2_000);
    const swBeforeOff = swRequests;
    expect(
      await idlePage.evaluate(
        async () =>
          (
            await (
              navigator as unknown as BrowserNavigator
            ).serviceWorker.getRegistrations()
          ).length,
      ),
    ).toBe(1);
    expect(idleLoads).toBe(loadsBefore);

    // Step 2: assets switch to `off` while feed stays Live (no reconnect).
    assetsSocket = stackOff.assets.socketPath;
    await waitForWorkerRemoved(idlePage, 25_000);
    await idlePage
      .getByText("Live", { exact: true })
      .waitFor({ timeout: 20_000 });
    expect(await idlePage.locator("script[src]").getAttribute("src")).toBe(
      "./relay.js",
    );
    expect(idleLoads - loadsBefore).toBe(1);
    expect(swRequests).toBeGreaterThan(swBeforeOff);
    expect(swRequests - swBeforeOff).toBeLessThanOrEqual(6);

    // Busy tab kept its unsaved text without reloading.
    expect(
      await busyPage.evaluate(() => ({
        build: document.documentElement.getAttribute("data-device-build"),
        draft: (
          document.querySelector("#draft-guard") as { value?: string } | null
        )?.value,
      })),
    ).toEqual({ build: startBuild, draft: "unsaved note" });
  } finally {
    await context.close();
    stackOn?.close();
    stackOff?.close();
    await stackOn?.stopHub();
    await stackOff?.stopHub();
    proxy.close();
  }
}

async function verifyStaggeredReleases(browser: Browser): Promise<void> {
  await Promise.all([
    runHubAheadOfFront(browser),
    runHubAheadOfFront(browser, true),
    runFrontAheadOfHub(browser),
    runFrontCatchesUpAfterExhaustion(browser),
    runWorkerOffTwoSteps(browser),
  ]);
}

test.skipIf(skipsOnWindows("file-system", "front uses a Unix socket"))(
  "Chromium handles staggered releases: Hub ahead, front ahead, late front catch-up, and split worker-off",
  async () => {
    const browser = await chromium.launch(browserLaunchOptions());
    try {
      await verifyStaggeredReleases(browser);
    } finally {
      await browser.close();
    }
  },
  90_000,
);

const webkitPath = webkitExecutable();
test.skipIf(
  skipsOnWindows("file-system", "front uses a Unix socket") ||
    (!webkitPath && !REQUIRE_WEBKIT),
)(
  "WebKit handles staggered releases: Hub ahead, front ahead, late front catch-up, and split worker-off",
  async () => {
    assert(
      webkitPath,
      "JIG_REQUIRE_WEBKIT=1 is set but no Playwright WebKit binary was found",
    );
    const browser = await webkit.launch({ executablePath: webkitPath });
    try {
      await verifyStaggeredReleases(browser);
    } finally {
      await browser.close();
    }
  },
  90_000,
);
