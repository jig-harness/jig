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
import {
  advanceReleaseTime,
  cycleFeed,
  dashboardLoads,
  instrumentStaggeredRelay,
  openCachedPage,
  type TestPage,
  waitForBuild,
  waitForLooks,
  waitForScheduledLook,
} from "./dashboard-pwa-staggered-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { within } from "./hub-server-inbox.ts";
import { prepareProtocol } from "./hub-server-install.ts";

declare const document: BrowserWindow["document"];
declare const location: BrowserWindow["location"];
declare const caches: { keys(): Promise<string[]> };

const ROOT = join(import.meta.dirname, "../..");
const REQUIRE_WEBKIT = process.env.JIG_REQUIRE_WEBKIT === "1";

let builtDir = "";
let baseRelay: ReturnType<typeof loadRelay>;

beforeAll(async () => {
  await prepareProtocol();
  builtDir = mkdtempSync(join(tmpdir(), "jig-pwa-staggered-"));
  const { digest } = await buildPackage(ROOT, "packages/app", builtDir);
  const relay = loadRelay(builtDir, digest);
  baseRelay = changedRelay(relay, "", instrumentStaggeredRelay);
}, 120_000);

afterAll(() => {
  if (builtDir) rmSync(builtDir, { recursive: true, force: true });
});

const CASE_TIMEOUT_MS = 90_000;
// Below the page's 6-second deadline for a worker check.
const FIRST_CHECK_HOLD_LIMIT_MS = 4_000;

/** Resolves whether the page left its first registration to a release look. */
async function waitForActiveWorker(page: Page): Promise<boolean> {
  let deferred = false;
  const observation = waitForObservation(page, async () => {
    const state = await page.evaluate(async () => {
      const worker = (navigator as unknown as BrowserNavigator).serviceWorker;
      if (
        worker.controller &&
        (await worker.ready).active?.state === "activated"
      )
        return "active";
      // A feed that turns Live before the first registration answers starts a
      // release series, and the page leaves registering to its next look.
      if ((await worker.getRegistrations()).length > 0) return "registered";
      if (!document.documentElement.hasAttribute("data-release-timer"))
        return "unregistered";
      (globalThis as typeof globalThis & TestPage).advanceToNextReleaseLook();
      return "deferred";
    });
    if (state === "deferred") deferred = true;
    return state === "active";
  });
  assert(
    await within(observation, 30_000),
    "Timed out waiting for the first worker to control the page",
  );
  return deferred;
}

async function waitForObservation(
  page: Page,
  observe: () => Promise<boolean>,
): Promise<true> {
  for (;;) {
    try {
      if (await observe()) return true;
    } catch (error) {
      // A navigation can replace the execution context while sampling it.
      if (page.isClosed()) throw error;
      if (
        !(error instanceof Error) ||
        !/context.*destroyed|navigation/i.test(error.message)
      )
        throw error;
    }
    await Bun.sleep(50);
  }
}

async function waitForWorkerRemoved(page: Page): Promise<void> {
  await waitForObservation(page, () =>
    page.evaluate(async () => {
      const worker = (navigator as unknown as BrowserNavigator).serviceWorker;
      const [registrations, buckets] = await Promise.all([
        worker.getRegistrations(),
        caches.keys(),
      ]);
      return (
        registrations.length === 0 &&
        buckets.length === 0 &&
        !document.documentElement.hasAttribute("data-device-build") &&
        document.querySelector("script[src]")?.getAttribute("src") ===
          "./relay.js"
      );
    }),
  );
  await page.waitForLoadState("domcontentloaded");
}

// Keep navigation's native soft updates out of the measured app looks.
// The browser still fetches and installs real workers for each app update.
async function observeWorkerLooks(
  page: Page,
  checking: (delta: number) => void,
): Promise<void> {
  await page.exposeFunction("recordWorkerCheck", checking);
  await page.addInitScript(() => {
    if (!location.protocol.startsWith("http")) return;
    const browser = globalThis as typeof globalThis &
      TestPage & {
        recordWorkerCheck(delta: number): Promise<void>;
        ServiceWorkerRegistration: {
          prototype: { update(): Promise<unknown> };
        };
      };
    // Advance the release scheduler independently of the feed’s network and
    // heartbeat timers. Keep its real requested delays and cancellation rules.
    const schedule = setTimeout;
    const cancel = clearTimeout;
    const pending = new Map<
      ReturnType<typeof setTimeout>,
      { at: number; fire: () => void }
    >();
    const reportSchedule = () => {
      document.documentElement?.toggleAttribute(
        "data-release-timer",
        pending.size > 0,
      );
    };
    const clockKey = "staggered-test-clock";
    let now = Number(sessionStorage.getItem(clockKey) ?? Date.now());
    const moveClock = (time: number) => {
      now = time;
      sessionStorage.setItem(clockKey, String(now));
    };
    browser.staggeredReleaseNow = () => now;
    browser.advanceReleaseTime = (ms) => {
      moveClock(now + ms);
      let fired = 0;
      for (const [id, timer] of pending) {
        if (timer.at > now) continue;
        pending.delete(id);
        cancel(id);
        fired += 1;
        timer.fire();
      }
      reportSchedule();
      return fired;
    };
    browser.advanceToNextReleaseLook = () => {
      const next = pending.values().next().value;
      if (next) browser.advanceReleaseTime(Math.max(next.at - now, 0));
    };
    browser.readControllerBuild = async () => {
      const worker = (navigator as unknown as BrowserNavigator).serviceWorker;
      const controller = worker.controller;
      if (!controller) return undefined;
      const channel = new MessageChannel();
      const reply = new Promise<string | undefined>((resolve) => {
        channel.port1.onmessage = ({ data }) => resolve(data?.build);
        schedule(() => resolve(undefined), 250);
      });
      controller.postMessage({ type: "JIG_SW_BUILD" }, [channel.port2]);
      try {
        const build = await reply;
        return worker.controller === controller ? build : undefined;
      } finally {
        channel.port1.close();
      }
    };
    globalThis.setTimeout = new Proxy(schedule, {
      apply(target, receiver, args) {
        const [callback, delay, ...rest] = args;
        // The dashboard release adopter schedules its drive callback.
        if (
          typeof callback !== "function" ||
          callback.name !== "drive" ||
          typeof delay !== "number"
        )
          return Reflect.apply(target, receiver, args);
        const at = now + delay;
        if (delay < 1_000) {
          // Leave the worker's message grace period on the browser timer.
          return schedule(() => {
            if (at > now) moveClock(at);
            callback(...rest);
          }, delay);
        }
        const id = schedule(() => undefined, 2 ** 31 - 1);
        pending.set(id, {
          at,
          fire: () => callback(...rest),
        });
        reportSchedule();
        return id;
      },
    });
    globalThis.clearTimeout = new Proxy(cancel, {
      apply(target, receiver, args) {
        if (pending.delete(args[0])) reportSchedule();
        return Reflect.apply(target, receiver, args);
      },
    });
    if (!browser.ServiceWorkerRegistration) return;
    const worker = (
      navigator as unknown as {
        serviceWorker: { getRegistration(scope?: string): Promise<unknown> };
      }
    ).serviceWorker;
    const getRegistration = worker.getRegistration.bind(worker);
    worker.getRegistration = (scope) => {
      const root = document.documentElement;
      root.dataset.workerLookups = String(
        Number(root.dataset.workerLookups ?? 0) + 1,
      );
      return getRegistration(scope);
    };
    const markFinished = () => {
      const root = document.documentElement;
      root.dataset.workerLooks = String(
        Number(root.dataset.workerLooks ?? 0) + 1,
      );
    };
    const prototype = browser.ServiceWorkerRegistration.prototype;
    const update = prototype.update;
    prototype.update = async function () {
      await browser.recordWorkerCheck(1);
      try {
        return await update.call(this);
      } finally {
        await browser.recordWorkerCheck(-1);
        markFinished();
      }
    };
    globalThis.fetch = new Proxy(fetch, {
      async apply(request, receiver, args) {
        // The page's own deadline for a worker check starts here.
        if (args[0] === "/sw.js")
          document.documentElement.dataset.firstCheckAt ??= String(
            performance.now(),
          );
        const response = await Reflect.apply(request, receiver, args);
        if (args[0] === "/sw.js") markFinished();
        return response;
      },
    });
  });
}

async function waitForFrontAdoption(
  page: Page,
  expected: string,
  stage: "intermediate worker" | "dashboard reload",
): Promise<void> {
  const controllerOnly = stage === "intermediate worker";
  let seen = "nothing observed";
  const observation = waitForObservation(page, async () => {
    const sample = await page.evaluate(
      async ({ build, controllerOnly }) => {
        const root = document.documentElement;
        const pageBuild = root.getAttribute("data-device-build");
        const hasRetry = root.hasAttribute("data-release-timer");
        const worker = (navigator as unknown as BrowserNavigator).serviceWorker;
        const [registration] = (await worker.getRegistrations()) as readonly {
          installing: { state: string } | null;
          waiting: { state: string } | null;
          active: object | null;
        }[];
        const settled =
          registration !== undefined &&
          !registration.installing &&
          !registration.waiting &&
          registration.active === worker.controller;
        const browser = globalThis as typeof globalThis & TestPage;
        const served = settled ? await browser.readControllerBuild() : "";
        const state = [
          `page ${pageBuild}`,
          `controller ${settled ? served : "not read while the worker settles"}`,
          `installing ${registration?.installing?.state ?? "none"}`,
          `waiting ${registration?.waiting?.state ?? "none"}`,
          `scheduled look ${hasRetry}`,
          `${root.dataset.workerLooks ?? 0} looks`,
        ].join(", ");
        if (!controllerOnly && pageBuild === build)
          return { done: true, state };
        // Once installation settles, run the adopter's next scheduled update.
        if ((controllerOnly || hasRetry) && served && served !== build)
          browser.advanceToNextReleaseLook();
        return { done: controllerOnly && served === build, state };
      },
      { build: expected, controllerOnly },
    );
    seen = sample.state;
    return sample.done;
  });
  assert(
    await within(observation, 30_000),
    `Timed out waiting for ${stage} for build ${expected}; last seen: ${seen}`,
  );
  if (!controllerOnly) await page.waitForLoadState("domcontentloaded");
}

async function runHubAheadOfFront(
  browser: Browser,
  intermediate = false,
): Promise<void> {
  const context: BrowserContext = await browser.newContext(
    devices["iPhone 13"],
  );
  context.setDefaultTimeout(0);
  context.setDefaultNavigationTimeout(0);
  using scratchA = enrollmentScratch({ realTime: true });
  using scratchB = enrollmentScratch({ realTime: true });
  using scratchMiddle = enrollmentScratch({ realTime: true });
  let middle: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let stackA: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let stackB: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let assetsSocket = "";
  let feedSocket = "";
  let swScriptRequests = 0;
  let checking = 0;
  let installed = false;
  const checkAsked = Promise.withResolvers<void>();
  const live = Promise.withResolvers<void>();
  const mayUpdate = () => !installed || checking > 0;
  const proxy = await openServeProxy(
    () => assetsSocket,
    () => feedSocket,
    mayUpdate,
    (path, headers) => {
      if (
        path === "/sw.js" &&
        headers["service-worker"] === "script" &&
        mayUpdate()
      ) {
        swScriptRequests += 1;
      }
    },
    {
      // Without the intermediate worker, the page's first worker check
      // answers only after the feed is Live, as on a slow device.
      responseDelay: (path, headers) => {
        if (intermediate || installed) return 0;
        if (path.startsWith("/feed/hello")) return checkAsked.promise;
        if (path !== "/sw.js" || headers["service-worker"] === "script")
          return 0;
        checkAsked.resolve();
        return live.promise;
      },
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
    await observeWorkerLooks(idlePage, (delta) => {
      checking += delta;
    });
    const idleLoads = dashboardLoads(idlePage, proxy.origin);

    await idlePage.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
    await idlePage.getByText("Live", { exact: true }).waitFor();
    // The page gives up on a worker check after 6 seconds, and then may
    // register on its first release look without deferring.
    const heldMs = await idlePage.evaluate(
      () =>
        performance.now() -
        Number(document.documentElement.dataset.firstCheckAt ?? Number.NaN),
    );
    live.resolve();
    const deferred = await waitForActiveWorker(idlePage);
    if (!intermediate && heldMs < FIRST_CHECK_HOLD_LIMIT_MS)
      expect(deferred).toBe(true);
    installed = true;

    await busyPage.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
    await waitForBuild(busyPage, startBuild);
    await busyPage.getByText("Live", { exact: true }).waitFor();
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

    // Restore feed from Hub B while assets still serve A.
    const loadsBefore = idleLoads();
    swScriptRequests = 0;
    assetsSocket = stackA.assets.socketPath;
    feedSocket = stackB.feed.socketPath;
    await idlePage.getByText("Live", { exact: true }).waitFor();
    await waitForLooks(idlePage, 1);
    expect(swScriptRequests).toBeGreaterThanOrEqual(1);
    if (middle) {
      assetsSocket = middle.assets.socketPath;
      await waitForFrontAdoption(
        idlePage,
        relayBuildName(middleRelay),
        "intermediate worker",
      );
    }
    const scriptsBeforeCatchup = swScriptRequests;
    expect(
      await idlePage.evaluate(() =>
        document.documentElement.getAttribute("data-device-build"),
      ),
    ).toBe(startBuild);
    expect(idleLoads()).toBe(loadsBefore);

    // Assets catch up to B while the feed stays Live (no feed interruption).
    assetsSocket = stackB.assets.socketPath;
    await waitForFrontAdoption(idlePage, nextBuild, "dashboard reload");
    await idlePage.getByText("Live", { exact: true }).waitFor();
    expect(
      await idlePage.locator("body").getAttribute("data-relay-version"),
    ).toBe("staggered-updated");
    expect(idleLoads() - loadsBefore).toBe(1);
    expect(swScriptRequests).toBeGreaterThan(scriptsBeforeCatchup);
    expect(swScriptRequests).toBeLessThanOrEqual(5);

    // Never reload a second time for the same named build.
    await cycleFeed(
      idlePage,
      proxy,
      (socket) => {
        feedSocket = socket;
      },
      stackB.feed.socketPath,
    );
    expect(idleLoads() - loadsBefore).toBe(1);

    // Busy tab returned to Live without reloading or losing its open dialog.
    await busyPage.getByText("Live", { exact: true }).waitFor();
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

async function runFrontAheadOfHub(browser: Browser): Promise<void> {
  const context: BrowserContext = await browser.newContext(
    devices["iPhone 13"],
  );
  context.setDefaultTimeout(0);
  context.setDefaultNavigationTimeout(0);
  using scratchA = enrollmentScratch({ realTime: true });
  using scratchB = enrollmentScratch({ realTime: true });
  let stackA: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let stackB: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let assetsSocket = "";
  let feedSocket = "";
  let swRequests = 0;
  let headerless = false;
  let swScriptRequests = 0;
  let checking = 0;
  let installed = false;
  const mayUpdate = () => !installed || checking > 0;
  const proxy = await openServeProxy(
    () => assetsSocket,
    () => feedSocket,
    mayUpdate,
    (path, headers) => {
      if (path === "/sw.js") {
        if (headers["service-worker"] === "script" && !mayUpdate()) return;
        swRequests += 1;
        if (headers["service-worker"] === "script") swScriptRequests += 1;
      }
    },
    { omitBuildHeader: () => headerless },
  );
  const cleanUp = async () => {
    await context.close();
    stackA?.close();
    stackB?.close();
    await stackA?.stopHub();
    await stackB?.stopHub();
    proxy.close();
  };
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
    await observeWorkerLooks(page, (delta) => {
      checking += delta;
    });
    const loads = dashboardLoads(page, proxy.origin);

    await page.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
    await page.getByText("Live", { exact: true }).waitFor();
    await waitForActiveWorker(page);
    installed = true;
    await openCachedPage(page, proxy.origin, startBuild);
    await page.getByText("Live", { exact: true }).waitFor();
    await page.waitForLoadState("load");

    // Push visits also look up the registration: let them finish first.
    await page
      .waitForFunction(
        () =>
          document.documentElement.dataset.pushVisitsOpen === "0" ||
          !Reflect.has(globalThis, "PushManager") ||
          typeof Reflect.get(globalThis, "Notification") === "undefined",
      )
      .catch((cause) => {
        throw new Error("Waiting for push visits to finish", { cause });
      });

    // Assets move ahead to B while feed still announces A.
    await advanceReleaseTime(page, 10_500);
    const lookupsBefore = await page
      .locator("html")
      .getAttribute("data-worker-lookups");
    const loadsBefore = loads();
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
    expect(await advanceReleaseTime(page, 1_500)).toBe(0);
    expect(
      await page.evaluate(() =>
        document.documentElement.getAttribute("data-device-build"),
      ),
    ).toBe(startBuild);
    expect(await page.locator("html").getAttribute("data-worker-lookups")).toBe(
      lookupsBefore,
    );
    expect(swRequests).toBe(0);
    expect(loads()).toBe(loadsBefore);

    // Now Hub catches up to B: the page checks once and adopts B in one reload.
    await cycleFeed(
      page,
      proxy,
      (s) => {
        feedSocket = s;
      },
      stackB.feed.socketPath,
    );
    await waitForBuild(page, nextBuild);
    await page.getByText("Live", { exact: true }).waitFor();
    expect(await page.locator("body").getAttribute("data-relay-version")).toBe(
      "front-ahead",
    );
    expect(loads() - loadsBefore).toBe(1);
    expect(swScriptRequests).toBeGreaterThanOrEqual(1);
    expect(swScriptRequests).toBeLessThanOrEqual(2);

    // Roll back across a sustained outage to a hub without a build header.
    const loadsBeforeRollback = loads();
    feedSocket = "";
    proxy.closeFeed();
    await page.getByText(/^Offline(?: ·|$)/).waitFor();
    await advanceReleaseTime(page, 10_500);
    headerless = true;
    assetsSocket = stackA.assets.socketPath;
    feedSocket = stackA.feed.socketPath;
    await waitForBuild(page, startBuild);
    await page.getByText("Live", { exact: true }).waitFor();
    expect(loads()).toBe(loadsBeforeRollback + 1);
  } catch (error) {
    await cleanUp().catch(() => undefined); // Keep the case's own error.
    throw error;
  }
  await cleanUp();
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
  context.setDefaultTimeout(0);
  context.setDefaultNavigationTimeout(0);
  using scratchA = enrollmentScratch({ realTime: true });
  using scratchB = enrollmentScratch({ realTime: true });
  let stackA: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let stackB: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let assetsSocket = "";
  let feedSocket = "";
  let swScriptRequests = 0;
  let checking = 0;
  let installed = false;
  const mayUpdate = () => !installed || checking > 0;
  const proxy = await openServeProxy(
    () => assetsSocket,
    () => feedSocket,
    mayUpdate,
    (path, headers) => {
      if (
        path === "/sw.js" &&
        headers["service-worker"] === "script" &&
        mayUpdate()
      ) {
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
    await observeWorkerLooks(page, (delta) => {
      checking += delta;
    });
    const loads = dashboardLoads(page, proxy.origin);

    await page.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
    await page.getByText("Live", { exact: true }).waitFor();
    await waitForActiveWorker(page);
    installed = true;

    const preReleaseLooks = await page.evaluate(() =>
      Number(document.documentElement.dataset.workerLooks ?? 0),
    );
    await advanceReleaseTime(page, 10_500);
    const loadsBefore = loads();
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
    await waitForLooks(page, preReleaseLooks + 1);
    expect(swScriptRequests).toBe(1);
    const look1At = await page.evaluate(() =>
      (globalThis as typeof globalThis & TestPage).staggeredReleaseNow(),
    );

    // Look 2 on the first growing staggered timer (~15 s) while staying Live.
    await waitForScheduledLook(page);
    expect(await advanceReleaseTime(page, 12_000)).toBe(0);
    expect(swScriptRequests).toBe(1);
    expect(await advanceReleaseTime(page, 3_000)).toBe(1);
    await waitForLooks(page, preReleaseLooks + 2);
    expect(swScriptRequests).toBe(2);
    expect(
      (await page.evaluate(() =>
        (globalThis as typeof globalThis & TestPage).staggeredReleaseNow(),
      )) - look1At,
    ).toBeGreaterThanOrEqual(12_000);

    // Wait past the 10 s cooldown: next timer is 1 min, so zero extra timed
    // looks occur in the meantime.
    await waitForScheduledLook(page);
    expect(await advanceReleaseTime(page, 10_500)).toBe(0);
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
    await waitForLooks(page, preReleaseLooks + 3);
    expect(swScriptRequests).toBe(3);

    // Look 4 pulled forward by another return to Live past cooldown.
    await waitForScheduledLook(page);
    expect(await advanceReleaseTime(page, 10_500)).toBe(0);
    await cycleFeed(
      page,
      proxy,
      (s) => {
        feedSocket = s;
      },
      stackB.feed.socketPath,
    );
    await waitForLooks(page, preReleaseLooks + 4);
    expect(swScriptRequests).toBe(4);

    // The series ends while Live. A front that catches up afterward needs a fresh Live transition.
    expect(await advanceReleaseTime(page, 10_500)).toBe(0);
    assetsSocket = stackB.assets.socketPath;
    expect(await advanceReleaseTime(page, 1_500)).toBe(0);
    expect(swScriptRequests).toBe(4);
    expect(loads()).toBe(loadsBefore);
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
    expect(loads()).toBe(loadsBefore + 1);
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
  context.setDefaultTimeout(0);
  context.setDefaultNavigationTimeout(0);
  using scratchOn = enrollmentScratch({ realTime: true });
  using scratchOff = enrollmentScratch({ realTime: true });
  let stackOn: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let stackOff: Awaited<ReturnType<typeof openRelayStack>> | undefined;
  let assetsSocket = "";
  let feedSocket = "";
  let swRequests = 0;
  let installed = false;
  const proxy = await openServeProxy(
    () => assetsSocket,
    () => feedSocket,
    () => !installed,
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
    await observeWorkerLooks(idlePage, () => undefined);
    const idleLoads = dashboardLoads(idlePage, proxy.origin);

    await idlePage.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
    await idlePage.getByText("Live", { exact: true }).waitFor();
    await waitForActiveWorker(idlePage);
    installed = true;

    await busyPage.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
    await waitForBuild(busyPage, startBuild);
    await busyPage.getByText("Live", { exact: true }).waitFor();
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

    // Step 1: feed announces `off` while assets still serve enabled `/sw.js`.
    const loadsBefore = idleLoads();
    swRequests = 0;
    assetsSocket = stackOn.assets.socketPath;
    feedSocket = stackOff.feed.socketPath;
    await idlePage.getByText("Live", { exact: true }).waitFor();
    await waitForLooks(idlePage, 1);
    expect(swRequests).toBeGreaterThanOrEqual(1);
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
    expect(idleLoads()).toBe(loadsBefore);

    // Step 2: assets switch to `off` while feed stays Live (no reconnect).
    assetsSocket = stackOff.assets.socketPath;
    await waitForScheduledLook(idlePage);
    expect(await advanceReleaseTime(idlePage, 15_000)).toBe(1);
    await waitForWorkerRemoved(idlePage);
    await idlePage.getByText("Live", { exact: true }).waitFor();
    expect(await idlePage.locator("script[src]").getAttribute("src")).toBe(
      "./relay.js",
    );
    expect(idleLoads() - loadsBefore).toBe(1);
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

const cases = [
  ["hub ahead of the front", (browser: Browser) => runHubAheadOfFront(browser)],
  [
    "hub ahead of the front through an intermediate worker",
    (browser: Browser) => runHubAheadOfFront(browser, true),
  ],
  ["front ahead of the hub and a headerless rollback", runFrontAheadOfHub],
  [
    "front catches up after the first series ends",
    runFrontCatchesUpAfterExhaustion,
  ],
  ["workers switch off in two steps", runWorkerOffTwoSteps],
] as const;

async function runCase(
  launch: (timeout: number) => Promise<Browser>,
  run: (browser: Browser) => Promise<void>,
): Promise<void> {
  const started = performance.now();
  const browser = await launch(CASE_TIMEOUT_MS);
  const closeAtDeadline = setTimeout(
    () => {
      void browser
        .close({ reason: "Staggered-release case deadline expired" })
        .catch(() => undefined);
    },
    CASE_TIMEOUT_MS - (performance.now() - started),
  );
  try {
    await run(browser);
  } finally {
    clearTimeout(closeAtDeadline);
    await browser.close();
  }
}

const windows = skipsOnWindows("file-system", "front uses a Unix socket");
const webkitPath = webkitExecutable();
for (const [name, run] of cases) {
  test.skipIf(windows)(
    `Chromium: ${name}`,
    () =>
      runCase(
        (timeout) => chromium.launch({ ...browserLaunchOptions(), timeout }),
        run,
      ),
    CASE_TIMEOUT_MS + 10_000,
  );

  test.skipIf(windows || (!webkitPath && !REQUIRE_WEBKIT))(
    `WebKit: ${name}`,
    () => {
      assert(
        webkitPath,
        "JIG_REQUIRE_WEBKIT=1 is set but no Playwright WebKit binary was found",
      );
      return runCase(
        (timeout) => webkit.launch({ executablePath: webkitPath, timeout }),
        run,
      );
    },
    CASE_TIMEOUT_MS + 10_000,
  );
}
