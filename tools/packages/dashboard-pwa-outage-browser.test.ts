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
declare const caches: { keys(): Promise<string[]> };

const ROOT = join(import.meta.dirname, "../..");
/** Longer than ADOPT_MS (10 s), cooldowns (10 s), fetch timeouts (8 s), and backoff (4 s). */
const OUTAGE_MS = 12_500;
const REQUIRE_WEBKIT = process.env.JIG_REQUIRE_WEBKIT === "1";

let builtDir = "";
let baseRelay: ReturnType<typeof loadRelay>;

beforeAll(async () => {
  await prepareProtocol();
  builtDir = mkdtempSync(join(tmpdir(), "jig-pwa-outage-"));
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
  timeout = 20_000,
): Promise<void> {
  await page.waitForFunction(
    (name) =>
      document.documentElement.getAttribute("data-device-build") === name,
    expected,
    { timeout },
  );
}

async function waitForWorkerRemoved(
  page: Page,
  timeout = 25_000,
  fromDevice = false,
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
      if (
        state.deviceBuild === fromDevice &&
        state.regs === 0 &&
        state.caches === 0
      )
        return;
    } catch {
      // Reload navigation can briefly interrupt evaluate; retry until deadline.
    }
    await Bun.sleep(100);
  }
  throw new Error(
    "Timed out waiting for worker registration and caches to clear",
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
    let idleLoads = 0;
    idlePage.on("domcontentloaded", () => {
      idleLoads += 1;
    });

    await idlePage.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
    await idlePage
      .getByText("Live", { exact: true })
      .waitFor({ timeout: 20_000 });
    await waitForActiveWorker(idlePage);

    // Second tab opens from cache and keeps a dialog open so it must never reload.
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

    // Stop the Hub, reopen the idle tab from the device cache during the outage,
    // and keep the Hub unavailable longer than every time limit in the code.
    await stop();
    await idlePage.goto("about:blank");
    const cached = await idlePage.goto(`${proxy.origin}/`, {
      waitUntil: "domcontentloaded",
    });
    assert(cached?.fromServiceWorker());
    await waitForBuild(idlePage, startBuild);
    await Bun.sleep(OUTAGE_MS);

    const loadsBeforeRecovery = idleLoads;
    swRequests = 0;
    swScriptRequests = 0;
    await serve(upgradeScratch, nextRelay);

    // Idle tab returns to Live and automatically adopts the new build once.
    await waitForBuild(idlePage, nextBuild, 25_000);
    await idlePage
      .getByText("Live", { exact: true })
      .waitFor({ timeout: 20_000 });
    expect(
      await idlePage.locator("body").getAttribute("data-relay-version"),
    ).toBe("outage-updated");
    // Exactly one automatic adoption reload after recovery.
    expect(idleLoads - loadsBeforeRecovery).toBe(1);
    expect(swScriptRequests).toBeGreaterThanOrEqual(1);
    expect(swScriptRequests).toBeLessThanOrEqual(2);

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

    // A later reconnect to the same build triggers zero /sw.js requests and zero reloads.
    await busyPage.close();
    await idlePage.waitForLoadState("load");
    // Let Chromium's ~1.6 s post-navigation soft-update check from the reload
    // finish before measuring the subsequent same-build reconnect.
    await Bun.sleep(2_500);
    const loadsBeforeSame = idleLoads;
    await stop();
    await idlePage
      .getByText("Live", { exact: true })
      .waitFor({ state: "hidden", timeout: 10_000 });
    swRequests = 0;
    helloRequests = 0;
    await serve(sameScratch, nextRelay);
    await idlePage
      .getByText("Live", { exact: true })
      .waitFor({ timeout: 20_000 });
    expect(helloRequests).toBeGreaterThanOrEqual(1);
    await Bun.sleep(1_000);
    expect(swRequests).toBe(0);
    expect(idleLoads).toBe(loadsBeforeSame);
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
  try {
    const startBuild = relayBuildName(baseRelay);
    await serve(initialScratch, true);
    const page = await newPwaPage(context);
    await page.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
    await page.getByText("Live", { exact: true }).waitFor({ timeout: 20_000 });
    await waitForActiveWorker(page);

    if (keepFeedDown) await serve(disabledScratch, false);
    else await stop();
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
    const cached = await page.goto(`${proxy.origin}/`, {
      waitUntil: "domcontentloaded",
    });
    assert(cached?.fromServiceWorker());
    await waitForBuild(page, startBuild);
    if (!keepFeedDown) {
      await Bun.sleep(OUTAGE_MS);
      swRequests = 0;
      swScriptRequests = 0;
      await serve(disabledScratch, false);
    }

    await waitForWorkerRemoved(page, 25_000, hasDraft);
    if (keepFeedDown) {
      if (!hasDraft) {
        await page
          .locator('script[src="./relay.js"]')
          .waitFor({ state: "attached" });
      }
      await page.waitForLoadState("domcontentloaded");
      expect(delayedOff).toBeGreaterThan(0);
      expect(await page.getByText("Live", { exact: true }).count()).toBe(0);
      expect(loads).toBe(hasDraft ? 1 : 2);
      if (hasDraft) {
        expect(await page.locator("#off-draft").inputValue()).toBe("unsaved");
        return;
      }
    } else {
      await page
        .getByText("Live", { exact: true })
        .waitFor({ timeout: 20_000 });
      expect(swScriptRequests).toBe(0);
      expect(swRequests).toBeLessThanOrEqual(2);
    }
    expect(await page.locator("script[src]").getAttribute("src")).toBe(
      "./relay.js",
    );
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
  async () => {
    const browser = await chromium.launch(browserLaunchOptions());
    try {
      await verifyOutageRecovery(browser);
    } finally {
      await browser.close();
    }
  },
  60_000,
);

const webkitPath = webkitExecutable();
test.skipIf(
  skipsOnWindows("file-system", "front uses a Unix socket") ||
    (!webkitPath && !REQUIRE_WEBKIT),
)(
  "WebKit adopts a new build or worker kill switch after a Hub outage longer than every adoption limit",
  async () => {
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
  },
  60_000,
);

test.skipIf(skipsOnWindows("file-system", "front uses a Unix socket"))(
  "Chromium honors delayed worker-off while the feed stays down",
  async () => {
    const browser = await chromium.launch(browserLaunchOptions());
    try {
      await runWorkerOffOutage(browser, "without-feed");
      await runWorkerOffOutage(browser, "with-draft");
    } finally {
      await browser.close();
    }
  },
  45_000,
);

test.skipIf(
  skipsOnWindows("file-system", "front uses a Unix socket") ||
    (!webkitPath && !REQUIRE_WEBKIT),
)(
  "WebKit honors delayed worker-off while the feed stays down",
  async () => {
    assert(
      webkitPath,
      "JIG_REQUIRE_WEBKIT=1 is set but no Playwright WebKit binary was found",
    );
    const browser = await webkit.launch({ executablePath: webkitPath });
    try {
      await runWorkerOffOutage(browser, "without-feed");
      await runWorkerOffOutage(browser, "with-draft");
    } finally {
      await browser.close();
    }
  },
  45_000,
);
