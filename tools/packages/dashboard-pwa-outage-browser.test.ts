// Scope: real Chromium and WebKit verification that a cached dashboard opened
// during a Hub outage longer than every adoption and cooldown window adopts a
// newer release or honours a service-worker kill switch once the feed returns
// to Live, without interrupting busy tabs or requesting /sw.js on same-build
// reconnects.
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
declare const location: BrowserWindow["location"];
declare const sessionStorage: BrowserWindow["sessionStorage"];
declare const caches: { keys(): Promise<string[]> };

const ROOT = join(import.meta.dirname, "../..");
/** Longer than ADOPT_MS (10 s), cooldowns (10 s), fetch timeouts (8 s), and backoff (4 s). */
const OUTAGE_MS = 12_500;
const STATE_WAIT_MS = 30_000;
const OUTAGE_TEST_MS = 60_000;
const WORKER_OFF_TEST_MS = 45_000;
/** Room Bun gives a test beyond its waits, to report a stall and close the stack. */
const REPORT_MS = 8_000;
const SUMMARY_WAIT_MS = 2_000;
const NAVIGATION_ERROR = /context.*destroyed|navigation|frame was detached/i;
const PAGE_BUILDS_KEY = "jig-test-page-builds";
const REQUIRE_WEBKIT = process.env.JIG_REQUIRE_WEBKIT === "1";

let builtDir = "";
let baseRelay: ReturnType<typeof loadRelay>;
/** Before Bun's own limit for the running test, so a wait names its step. */
let testDeadline = Number.POSITIVE_INFINITY;

function withinBudget(
  limitMs: number,
  run: () => Promise<void>,
): () => Promise<void> {
  return async () => {
    testDeadline = Date.now() + limitMs;
    try {
      await run();
    } finally {
      testDeadline = Number.POSITIVE_INFINITY;
    }
  };
}

/** A Playwright timeout that ends inside the running test's budget. */
function budgetMs(limitMs: number): number {
  return Math.max(1, Math.min(limitMs, testDeadline - Date.now()));
}

/** Settles with `late` after `ms`, so a pending page promise cannot outlast a wait. */
async function settleWithin<T>(
  work: Promise<T>,
  ms: number,
): Promise<T | "late"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<"late">((resolve) => {
    timer = setTimeout(resolve, Math.max(0, ms), "late");
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

beforeAll(async () => {
  await prepareProtocol();
  builtDir = mkdtempSync(join(tmpdir(), "jig-pwa-outage-"));
  const { digest } = await buildPackage(ROOT, "packages/app", builtDir);
  baseRelay = loadRelay(builtDir, digest);
}, 120_000);

afterAll(() => {
  if (builtDir) rmSync(builtDir, { recursive: true, force: true });
});

async function pageBuildSummary(page: Page): Promise<string> {
  try {
    const summary = await settleWithin(readPageBuilds(page), SUMMARY_WAIT_MS);
    return summary === "late"
      ? `the page build could not be read within ${SUMMARY_WAIT_MS} ms`
      : summary;
  } catch (error) {
    return `the page build could not be read (${error instanceof Error ? error.message : String(error)})`;
  }
}

async function readPageBuilds(page: Page): Promise<string> {
  return page.evaluate((key) => {
    const root = document.documentElement;
    const device = root?.getAttribute("data-device-build") ?? "none";
    const dashboard = root?.getAttribute("data-dashboard-build") ?? "none";
    let recorded: unknown;
    try {
      const raw = sessionStorage.getItem(key);
      recorded = raw ? JSON.parse(raw) : undefined;
    } catch {
      recorded = undefined;
    }
    const shown = `the page shows device build ${device} and dashboard build ${dashboard}`;
    return Array.isArray(recorded)
      ? `${shown}; it recorded ${JSON.stringify(recorded)}`
      : shown;
  }, PAGE_BUILDS_KEY);
}

/** One bounded sample: `late` when it did not settle in time, false while navigating. */
async function observeOnce(
  page: Page,
  observe: () => Promise<boolean>,
  ms: number,
): Promise<boolean | "late"> {
  try {
    return await settleWithin(observe(), ms);
  } catch (error) {
    // A navigation can replace the execution context while sampling it.
    if (
      page.isClosed() ||
      !(error instanceof Error) ||
      !NAVIGATION_ERROR.test(error.message)
    )
      throw error;
    return false;
  }
}

async function waitForPageState(
  page: Page,
  what: string,
  observe: () => Promise<boolean>,
): Promise<void> {
  const deadline = Math.min(Date.now() + STATE_WAIT_MS, testDeadline);
  for (;;) {
    const left = deadline - Date.now();
    if (left > 0 && (await observeOnce(page, observe, left)) === true) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out waiting for ${what}; ${await pageBuildSummary(page)}`,
      );
    }
    await Bun.sleep(50);
  }
}

/** Records the build each document shows as it loads, before a delayed
 * worker-off reload can replace the cached page and hide it from the test. */
async function recordPageBuilds(page: Page): Promise<void> {
  await page.addInitScript((key) => {
    if (!location.protocol.startsWith("http")) return;
    let recorded = false;
    const record = () => {
      if (recorded) return;
      const root = document.documentElement;
      if (!root) return;
      const deviceBuild = root.getAttribute("data-device-build");
      const dashboardBuild = root.getAttribute("data-dashboard-build");
      if (deviceBuild === null && dashboardBuild === null) return;
      try {
        const raw = sessionStorage.getItem(key);
        const prior: unknown = raw ? JSON.parse(raw) : [];
        const builds: unknown[] = Array.isArray(prior) ? prior : [];
        builds.push({ deviceBuild, dashboardBuild });
        sessionStorage.setItem(key, JSON.stringify(builds));
        // Only a stored entry counts, so a later lifecycle event retries a refusal.
        recorded = true;
      } catch {
        // A document leaving the page can be refused storage.
      }
    };
    document.addEventListener("readystatechange", record);
    document.addEventListener("DOMContentLoaded", record);
  }, PAGE_BUILDS_KEY);
}

async function waitForRecordedBuild(
  page: Page,
  expected: string,
  what: string,
): Promise<void> {
  await waitForPageState(page, what, async () => {
    const builds = await page.evaluate((key) => {
      const raw = sessionStorage.getItem(key);
      if (!raw) return [] as string[];
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [] as string[];
      return parsed
        .map((entry) =>
          typeof entry === "object" && entry !== null
            ? (entry as { deviceBuild?: unknown }).deviceBuild
            : undefined,
        )
        .filter((build): build is string => typeof build === "string");
    }, PAGE_BUILDS_KEY);
    return builds.includes(expected);
  });
}

async function waitForActiveWorker(page: Page): Promise<void> {
  await waitForPageState(page, "the active service worker", async () =>
    page.evaluate(
      async () =>
        (await (navigator as unknown as BrowserNavigator).serviceWorker.ready)
          .active?.state === "activated",
    ),
  );
}

async function waitForBuild(page: Page, expected: string): Promise<void> {
  await waitForPageState(page, `the page to show build ${expected}`, async () =>
    page.evaluate(
      (name) =>
        document.documentElement.getAttribute("data-device-build") === name,
      expected,
    ),
  );
}

async function waitForWorkerRemoved(
  page: Page,
  fromDevice = false,
): Promise<void> {
  await waitForPageState(
    page,
    fromDevice
      ? "the worker registration and caches to clear while the page keeps its build"
      : "the worker registration and caches to clear and the page to load without a device build",
    async () => {
      const state = await page.evaluate(async () => ({
        deviceBuild: document.documentElement.hasAttribute("data-device-build"),
        regs: (
          await (
            navigator as unknown as BrowserNavigator
          ).serviceWorker.getRegistrations()
        ).length,
        caches: (await caches.keys()).length,
      }));
      return (
        state.deviceBuild === fromDevice &&
        state.regs === 0 &&
        state.caches === 0
      );
    },
  );
}

async function stalled(
  run: string,
  step: string,
  page: Page | undefined,
  error: unknown,
): Promise<Error> {
  const cause = error instanceof Error ? error : new Error(String(error));
  const shown = cause.message.includes("the page shows")
    ? ""
    : page
      ? `; ${await pageBuildSummary(page)}`
      : "; no page was opened";
  return new Error(
    `Stalled in the ${run} run while waiting for ${step}: ${cause.message}${shown}`,
    { cause },
  );
}

async function runNewBuildOutage(browser: Browser): Promise<void> {
  const context: BrowserContext = await browser.newContext(
    devices["iPhone 13"],
  );
  using initialScratch = enrollmentScratch({ realTime: true });
  using upgradeScratch = enrollmentScratch({ realTime: true });
  using sameScratch = enrollmentScratch({ realTime: true });
  let stack: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let assetsSocket = "";
  let feedSocket = "";
  let swRequests = 0;
  let swScriptRequests = 0;
  let helloRequests = 0;
  const proxy = await openServeProxy(
    () => assetsSocket,
    () => feedSocket,
    () => true,
    (path, headers) => {
      if (path === "/feed/hello") helloRequests += 1;
      if (path === "/sw.js") {
        swRequests += 1;
        if (headers["service-worker"] === "script") swScriptRequests += 1;
      }
    },
  );
  const stop = async () => {
    const current = stack;
    stack = undefined;
    current?.close();
    await current?.stopHub();
  };
  const serve = async (
    target: typeof initialScratch,
    relay: ReturnType<typeof loadRelay>,
  ) => {
    await stop();
    stack = await openRelayStack(target, proxy.origin, relay, true);
    assetsSocket = stack.assets.socketPath;
    feedSocket = stack.feed.socketPath;
  };
  let watchedPage: Page | undefined;
  let step = "serving the initial build";
  try {
    const startBuild = relayBuildName(baseRelay);
    const nextRelay = changedRelay(
      baseRelay,
      'document.body.dataset.relayVersion = "outage-updated";',
    );
    const nextBuild = relayBuildName(nextRelay);

    await serve(initialScratch, baseRelay);
    const idlePage = await newPwaPage(context);
    const busyPage = await newPwaPage(context);
    watchedPage = idlePage;
    let idleLoads = 0;
    idlePage.on("domcontentloaded", () => {
      idleLoads += 1;
    });

    step = "the initial dashboard to show";
    await idlePage.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
    step = "the initial dashboard to reach Live";
    await idlePage
      .getByText("Live", { exact: true })
      .waitFor({ timeout: budgetMs(20_000) });
    step = "the initial service worker to activate";
    await waitForActiveWorker(idlePage);

    // Second tab opens from cache and keeps a dialog open so it must never reload.
    step = "the second tab to load from the device cache";
    watchedPage = busyPage;
    await busyPage.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
    step = `the second tab to show build ${startBuild}`;
    await waitForBuild(busyPage, startBuild);
    step = "the second tab to reach Live";
    await busyPage
      .getByText("Live", { exact: true })
      .waitFor({ timeout: budgetMs(20_000) });
    await busyPage.evaluate(() => {
      const dialog = document.createElement("dialog");
      dialog.setAttribute("open", "");
      dialog.id = "busy-guard";
      document.body.append(dialog);
    });

    // Stop the Hub, reopen the idle tab from the device cache during the outage,
    // and keep the Hub unavailable longer than every time limit in the code.
    step = "the idle tab to reopen from the device cache during the outage";
    watchedPage = idlePage;
    await stop();
    await idlePage.goto("about:blank");
    const cached = await idlePage.goto(`${proxy.origin}/`, {
      waitUntil: "domcontentloaded",
    });
    assert(cached?.fromServiceWorker());
    step = `the cached idle tab to show build ${startBuild}`;
    await waitForBuild(idlePage, startBuild);
    await Bun.sleep(OUTAGE_MS);

    const loadsBeforeRecovery = idleLoads;
    swRequests = 0;
    swScriptRequests = 0;
    await serve(upgradeScratch, nextRelay);

    // Idle tab returns to Live and automatically adopts the new build once.
    step = `the idle tab to adopt build ${nextBuild}`;
    await waitForBuild(idlePage, nextBuild);
    step = "the adopted idle tab to reach Live";
    await idlePage
      .getByText("Live", { exact: true })
      .waitFor({ timeout: budgetMs(20_000) });
    step = "the idle tab's adoption reload";
    expect(
      await idlePage.locator("body").getAttribute("data-relay-version"),
    ).toBe("outage-updated");
    // Exactly one automatic adoption reload after recovery.
    expect(idleLoads - loadsBeforeRecovery).toBe(1);
    expect(swScriptRequests).toBeGreaterThanOrEqual(1);
    expect(swScriptRequests).toBeLessThanOrEqual(2);

    // Busy tab returned to Live without reloading or losing its open dialog.
    step = "the busy tab to return to Live";
    watchedPage = busyPage;
    await busyPage
      .getByText("Live", { exact: true })
      .waitFor({ timeout: budgetMs(20_000) });
    step = "the busy tab to keep its open dialog and device build";
    expect(
      await busyPage.evaluate(() => ({
        build: document.documentElement.getAttribute("data-device-build"),
        dialogOpen: document.querySelector("#busy-guard")?.hasAttribute("open"),
      })),
    ).toEqual({ build: startBuild, dialogOpen: true });

    // A later reconnect to the same build triggers zero /sw.js requests and zero reloads.
    step = "the same-build reconnect after the busy tab closes";
    watchedPage = idlePage;
    await busyPage.close();
    await idlePage.waitForLoadState("load");
    // Let Chromium's ~1.6 s post-navigation soft-update check from the reload
    // finish before measuring the subsequent same-build reconnect.
    await Bun.sleep(2_500);
    const loadsBeforeSame = idleLoads;
    await stop();
    step = "the idle tab to show the feed down";
    await idlePage
      .getByText("Live", { exact: true })
      .waitFor({ state: "hidden", timeout: budgetMs(10_000) });
    swRequests = 0;
    helloRequests = 0;
    await serve(sameScratch, nextRelay);
    step = "the idle tab to return to Live on the same build";
    await idlePage
      .getByText("Live", { exact: true })
      .waitFor({ timeout: budgetMs(20_000) });
    step = "the same-build reconnect to request no worker update";
    expect(helloRequests).toBeGreaterThanOrEqual(1);
    await Bun.sleep(1_000);
    expect(swRequests).toBe(0);
    expect(idleLoads).toBe(loadsBeforeSame);
  } catch (error) {
    throw await stalled("new-build outage", step, watchedPage, error);
  } finally {
    await context.close();
    await stop();
    proxy.close();
  }
}

async function runWorkerOffOutage(
  browser: Browser,
  mode: "with-feed" | "without-feed" | "with-draft" = "with-feed",
): Promise<void> {
  const keepFeedDown = mode !== "with-feed";
  const hasDraft = mode === "with-draft";
  const context: BrowserContext = await browser.newContext(
    devices["iPhone 13"],
  );
  using initialScratch = enrollmentScratch({ realTime: true });
  using disabledScratch = enrollmentScratch({ realTime: true });
  let stack: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let assetsSocket = "";
  let feedSocket = "";
  let frontOff = false;
  let delayedOff = 0;
  let swRequests = 0;
  let swScriptRequests = 0;
  const proxy = await openServeProxy(
    () => assetsSocket,
    () => feedSocket,
    () => !(keepFeedDown && frontOff),
    (path, headers) => {
      if (path === "/sw.js") {
        swRequests += 1;
        if (headers["service-worker"] === "script") swScriptRequests += 1;
      }
    },
    {
      responseDelay(path, headers) {
        if (
          keepFeedDown &&
          frontOff &&
          path === "/sw.js" &&
          headers["service-worker"] !== "script"
        ) {
          delayedOff += 1;
          return 1_500;
        }
        return 0;
      },
    },
  );
  const stop = async () => {
    const current = stack;
    stack = undefined;
    current?.close();
    await current?.stopHub();
  };
  const serve = async (
    target: typeof initialScratch,
    serviceWorker: boolean,
  ) => {
    await stop();
    stack = await openRelayStack(
      target,
      proxy.origin,
      baseRelay,
      serviceWorker,
    );
    assetsSocket = stack.assets.socketPath;
    feedSocket = keepFeedDown && !serviceWorker ? "" : stack.feed.socketPath;
    frontOff = !serviceWorker;
  };
  let watchedPage: Page | undefined;
  let step = "serving the initial dashboard";
  try {
    const startBuild = relayBuildName(baseRelay);
    await serve(initialScratch, true);
    const page = await newPwaPage(context);
    watchedPage = page;
    step = "the initial dashboard to show";
    await page.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
    step = "the initial dashboard to reach Live";
    await page
      .getByText("Live", { exact: true })
      .waitFor({ timeout: budgetMs(20_000) });
    step = "the initial service worker to activate";
    await waitForActiveWorker(page);

    step = "the disabled Hub or outage to start";
    if (keepFeedDown) await serve(disabledScratch, false);
    else await stop();
    await page.evaluate((key) => {
      try {
        sessionStorage.removeItem(key);
      } catch {
        // The initial document can refuse storage.
      }
    }, PAGE_BUILDS_KEY);
    await recordPageBuilds(page);
    await page.goto("about:blank");
    if (hasDraft) {
      await page.addInitScript(() =>
        document.addEventListener("DOMContentLoaded", () => {
          const draft = document.createElement("textarea");
          draft.id = "off-draft";
          draft.value = "unsaved";
          document.body.append(draft);
        }),
      );
    }
    let loads = 0;
    page.on("domcontentloaded", () => {
      if (new URL(page.url()).origin === proxy.origin) loads += 1;
    });
    step = "the cached dashboard to reopen during the outage";
    const cached = await page.goto(`${proxy.origin}/`, {
      waitUntil: "domcontentloaded",
    });
    assert(cached?.fromServiceWorker());
    step = `the page to record that it showed build ${startBuild}`;
    await waitForRecordedBuild(page, startBuild, step);
    if (!keepFeedDown) {
      await Bun.sleep(OUTAGE_MS);
      swRequests = 0;
      swScriptRequests = 0;
      step = "the disabled Hub to return";
      await serve(disabledScratch, false);
    }

    step = hasDraft
      ? "the worker registration and caches to clear while the draft page keeps its build"
      : "the worker-off reload to replace the cached page and clear its registration and caches";
    await waitForWorkerRemoved(page, hasDraft);
    if (keepFeedDown) {
      if (!hasDraft) {
        step = "the worker-off network page to attach its relay script";
        await page
          .locator('script[src="./relay.js"]')
          .waitFor({ state: "attached", timeout: budgetMs(STATE_WAIT_MS) });
      }
      step = "the worker-off page's build and load count";
      await page.waitForLoadState("domcontentloaded");
      expect(delayedOff).toBeGreaterThan(0);
      expect(await page.getByText("Live", { exact: true }).count()).toBe(0);
      expect(loads).toBe(hasDraft ? 1 : 2);
      if (hasDraft) {
        step = "the unsaved draft to survive the worker off";
        expect(await page.locator("#off-draft").inputValue()).toBe("unsaved");
        return;
      }
    } else {
      step = "the dashboard to return to Live after the worker off";
      await page
        .getByText("Live", { exact: true })
        .waitFor({ timeout: budgetMs(20_000) });
      step = "the worker-off recovery to request no worker script";
      expect(swScriptRequests).toBe(0);
      expect(swRequests).toBeLessThanOrEqual(2);
    }
    step = "the network page's relay script";
    expect(await page.locator("script[src]").getAttribute("src")).toBe(
      "./relay.js",
    );
  } catch (error) {
    throw await stalled(`worker-off ${mode}`, step, watchedPage, error);
  } finally {
    await context.close();
    await stop();
    proxy.close();
  }
}

async function verifyOutageRecovery(browser: Browser): Promise<void> {
  await Promise.all([runNewBuildOutage(browser), runWorkerOffOutage(browser)]);
}

test.skipIf(skipsOnWindows("file-system", "front uses a Unix socket"))(
  "Chromium adopts a new build or worker kill switch after a Hub outage longer than every adoption limit",
  withinBudget(OUTAGE_TEST_MS, async () => {
    const browser = await chromium.launch(browserLaunchOptions());
    try {
      await verifyOutageRecovery(browser);
    } finally {
      await browser.close();
    }
  }),
  OUTAGE_TEST_MS + REPORT_MS,
);

const webkitPath = webkitExecutable();
test.skipIf(
  skipsOnWindows("file-system", "front uses a Unix socket") ||
    (!webkitPath && !REQUIRE_WEBKIT),
)(
  "WebKit adopts a new build or worker kill switch after a Hub outage longer than every adoption limit",
  withinBudget(OUTAGE_TEST_MS, async () => {
    assert(
      webkitPath,
      "JIG_REQUIRE_WEBKIT=1 is set but no Playwright WebKit binary was found",
    );
    const browser = await webkit.launch({ executablePath: webkitPath });
    try {
      await verifyOutageRecovery(browser);
    } finally {
      await browser.close();
    }
  }),
  OUTAGE_TEST_MS + REPORT_MS,
);

// One test per run, so each run has the whole limit and a stalled wait can
// still report its step before Bun ends the test.
for (const mode of ["without-feed", "with-draft"] as const) {
  test.skipIf(skipsOnWindows("file-system", "front uses a Unix socket"))(
    `Chromium honors delayed worker-off while the feed stays down (${mode})`,
    withinBudget(WORKER_OFF_TEST_MS, async () => {
      const browser = await chromium.launch(browserLaunchOptions());
      try {
        await runWorkerOffOutage(browser, mode);
      } finally {
        await browser.close();
      }
    }),
    WORKER_OFF_TEST_MS + REPORT_MS,
  );

  test.skipIf(
    skipsOnWindows("file-system", "front uses a Unix socket") ||
      (!webkitPath && !REQUIRE_WEBKIT),
  )(
    `WebKit honors delayed worker-off while the feed stays down (${mode})`,
    withinBudget(WORKER_OFF_TEST_MS, async () => {
      assert(
        webkitPath,
        "JIG_REQUIRE_WEBKIT=1 is set but no Playwright WebKit binary was found",
      );
      const browser = await webkit.launch({ executablePath: webkitPath });
      try {
        await runWorkerOffOutage(browser, mode);
      } finally {
        await browser.close();
      }
    }),
    WORKER_OFF_TEST_MS + REPORT_MS,
  );
}
