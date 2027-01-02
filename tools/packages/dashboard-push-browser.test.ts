// Scope: real Chromium verification of Relay's Web Push settings UI, service
// worker `push` and `notificationclick` handlers, and ready-to-merge count on
// page title and app icon across two open windows — against a live Hub and
// front proxy with zero real push service calls.
import { afterAll, expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { existsSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import type { BrowserWindow } from "happy-dom";
import {
  type Browser,
  type BrowserContext,
  chromium,
  type Page,
} from "playwright-core";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { createFront } from "../../packages/front/src/front.ts";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import {
  PUSH_CONFIG_PATH,
  type PushNotificationPayload,
} from "../../packages/protocol/src/web-push.ts";
import { buildPackage } from "./build-package.ts";
import {
  enrollmentScratch,
  FRONT_SECRET,
  type Scratch,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import { AGENT, asked, newTopic, questions } from "./hub-topic-requests.ts";
import { bearer, browser, issue, tokens } from "./hub-viewer-requests.ts";
import {
  decryptPush,
  keepReadyPull,
  makeDevice,
  makeVapid,
  PUBLIC_DNS,
  pushOf,
} from "./hub-web-push-fixture.ts";
import { keepPull, openWork, WIDGETS } from "./hub-work-fixture.ts";

declare const document: BrowserWindow["document"];
declare const window: BrowserWindow & {
  __badgeCalls?: (number | "clear")[];
};

const ROOT = join(import.meta.dirname, "../..");

const chromiumPath =
  process.env.JIG_TEST_CHROMIUM ??
  process.env.JIG_CHROMIUM ??
  Bun.which("chromium") ??
  Bun.which("google-chrome") ??
  chromium.executablePath();

const skipBrowser =
  skipsOnWindows("file-system", "front uses a Unix socket") ||
  !existsSync(chromiumPath);

let relayScratch: Scratch | undefined;
let builtRelay: ReturnType<typeof loadRelay> | undefined;
let sharedBrowser: Browser | undefined;

async function ensureSuiteReady() {
  if (!builtRelay) {
    await prepareProtocol();
    relayScratch = enrollmentScratch({ realTime: true });
    const relayDir = join(relayScratch.directory, "relay");
    const { digest } = await buildPackage(ROOT, "packages/app", relayDir);
    builtRelay = loadRelay(relayDir, digest);
  }
  if (!sharedBrowser) {
    sharedBrowser = await chromium.launch({
      executablePath: chromiumPath,
      headless: true,
    });
  }
  return { relay: builtRelay, browser: sharedBrowser };
}

afterAll(async () => {
  await sharedBrowser?.close();
  sharedBrowser = undefined;
  relayScratch?.[Symbol.dispose]();
  relayScratch = undefined;
  builtRelay = undefined;
});

function relayBundle() {
  assert(builtRelay, "expected Relay bundle built in ensureSuiteReady");
  return builtRelay;
}

async function openServeProxy(
  assetsSocket: () => string,
  feedSocket: () => string,
  signedIn: () => boolean,
) {
  const server = createServer((incoming, reply) => {
    const headers: Record<string, string> = {};
    for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
      const k = incoming.rawHeaders[i]?.toLowerCase() ?? "";
      const v = incoming.rawHeaders[i + 1] ?? "";
      if (k && k !== "host" && k !== "connection") headers[k] = v;
    }
    headers["x-forwarded-host"] = incoming.headers.host ?? "";
    headers["x-forwarded-for"] = "192.0.2.7";
    if (signedIn()) headers["tailscale-user-login"] = "alice@example.com";
    const path = incoming.url ?? "/";
    const out = httpRequest(
      {
        socketPath: path.startsWith("/feed/") ? feedSocket() : assetsSocket(),
        path,
        method: incoming.method ?? "GET",
        headers,
      },
      (res) => {
        reply.writeHead(res.statusCode ?? 502, res.headers);
        res.pipe(reply);
      },
    );
    out.on("error", () => {
      if (!reply.headersSent) {
        reply.writeHead(502, { "content-type": "text/plain; charset=utf-8" });
        reply.end("The Hub does not answer.\n");
      }
    });
    incoming.pipe(out);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert(addr && typeof addr !== "string");
  return {
    origin: `http://127.0.0.1:${addr.port}`,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

async function openFrontSocket(
  socketPath: string,
  hubUrl: string,
  origin: string,
) {
  const server = createFront({
    hubUrl,
    dashboardOrigin: origin,
    secret: FRONT_SECRET,
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    socketPath,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}

function browserPushShimScript(
  endpoint: string,
  p256dh: string,
  auth: string,
): string {
  return `(() => {
    if (location.origin === "null") return;
    window.__badgeCalls = [];
    Object.defineProperty(navigator, "setAppBadge", {
      configurable: true,
      value: async (count) => { window.__badgeCalls.push(count ?? 0); },
    });
    Object.defineProperty(navigator, "clearAppBadge", {
      configurable: true,
      value: async () => { window.__badgeCalls.push("clear"); },
    });
    let perm = localStorage.getItem("test-push-subscribed") ? "granted" : "default";
    window.Notification = Object.assign(function Notification() {}, {
      get permission() { return perm; },
      requestPermission: async () => { perm = "granted"; return "granted"; },
    });
    if (!("PushManager" in window)) window.PushManager = function PushManager() {};
    // A browser keeps its subscription when the page loads again.
    const KEPT = "test-push-subscribed";
    const makeSub = () => ({
      endpoint: ${JSON.stringify(endpoint)},
      toJSON: () => ({
        endpoint: ${JSON.stringify(endpoint)},
        keys: { p256dh: ${JSON.stringify(p256dh)}, auth: ${JSON.stringify(auth)} },
      }),
      unsubscribe: async () => { localStorage.removeItem(KEPT); return true; },
    });
    const fakePushManager = {
      getSubscription: async () => localStorage.getItem(KEPT) ? makeSub() : null,
      subscribe: async () => { localStorage.setItem(KEPT, "1"); return makeSub(); },
    };
    const origGetReg = navigator.serviceWorker?.getRegistration?.bind(navigator.serviceWorker);
    if (origGetReg) {
      navigator.serviceWorker.getRegistration = async (...args) => {
        const reg = await origGetReg(...args);
        if (!reg) return reg;
        Object.defineProperty(reg, "pushManager", {
          configurable: true,
          value: fakePushManager,
        });
        return reg;
      };
    }
  })();`;
}

async function openFrontsForHub(
  dir: string,
  hub: TestHub,
  origin: string,
  tag: string,
) {
  assert(hub.listeners.auth);
  const assetsFront = await openFrontSocket(
    join(dir, `assets-${tag}.sock`),
    hub.listeners.auth.origin,
    origin,
  );
  const feedFront = await openFrontSocket(
    join(dir, `feed-${tag}.sock`),
    hub.listeners.feed.origin,
    origin,
  );
  return {
    assetsFront,
    feedFront,
    close() {
      assetsFront.close();
      feedFront.close();
    },
  };
}

async function openPushHarness(
  scratch: Scratch,
  fakeEndpoint = "https://fcm.googleapis.com/fcm/send/chromium-dev-1",
) {
  const { relay, browser } = await ensureSuiteReady();
  const vapid = makeVapid(scratch.directory);
  const device = makeDevice();
  let assetsSocket = "";
  let feedSocket = "";
  let signedIn = true;
  let deliveries = 0;
  const delivered: PushNotificationPayload[] = [];
  const proxy = await openServeProxy(
    () => assetsSocket,
    () => feedSocket,
    () => signedIn,
  );
  let hub = await openWork(scratch, {
    relay,
    dashboardOrigin: proxy.origin,
    push: {
      vapid,
      lookup: PUBLIC_DNS,
      coalesceMs: 20,
      sendRaw: async ({ body }) => {
        deliveries += 1;
        delivered.push(decryptPush(body, device));
        return { status: 201, retryAfterHeader: null };
      },
    },
  });
  let fronts = await openFrontsForHub(
    scratch.directory,
    hub,
    proxy.origin,
    "1",
  );
  assetsSocket = fronts.assetsFront.socketPath;
  feedSocket = fronts.feedFront.socketPath;

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  await context.addInitScript(
    browserPushShimScript(fakeEndpoint, device.keys.p256dh, device.keys.auth),
  );
  const page1 = await context.newPage();
  const pageErrors: string[] = [];
  page1.on("pageerror", (err) => pageErrors.push(err.message));

  return {
    proxy,
    context,
    page1,
    pageErrors,
    fakeEndpoint,
    delivered,
    get hub() {
      return hub;
    },
    get deliveries() {
      return deliveries;
    },
    setSignedIn(next: boolean) {
      signedIn = next;
    },
    async switchToNoVapidHub(scratchOff: Scratch) {
      fronts.close();
      await hub[Symbol.asyncDispose]();
      hub = await openWork(scratchOff, {
        relay: relayBundle(),
        dashboardOrigin: proxy.origin,
      });
      fronts = await openFrontsForHub(
        scratchOff.directory,
        hub,
        proxy.origin,
        "2",
      );
      assetsSocket = fronts.assetsFront.socketPath;
      feedSocket = fronts.feedFront.socketPath;
    },
    async close() {
      await context.close();
      fronts.close();
      proxy.close();
      await hub[Symbol.asyncDispose]();
    },
  };
}

async function openLiveHome(page: Page, origin: string) {
  await page.goto(`${origin}/`, { waitUntil: "domcontentloaded" });
  await page
    .getByRole("heading", { name: "All work", exact: true })
    .waitFor({ timeout: 10_000 });
  await page.getByText("Live", { exact: true }).waitFor({ timeout: 10_000 });
}

async function waitForServiceWorkerReady(page: Page, origin: string) {
  const swUrl = await page.evaluate(async () => {
    const nav = navigator as unknown as {
      readonly serviceWorker: {
        readonly ready: Promise<{
          readonly active: { readonly scriptURL: string } | null;
        }>;
      };
    };
    const reg = await nav.serviceWorker.ready;
    return reg.active?.scriptURL ?? "";
  });
  expect(swUrl).toBe(`${origin}/sw.js`);
}

async function evaluateServiceWorkerPushAndClick(
  context: BrowserContext,
  origin: string,
) {
  const workers = context.serviceWorkers();
  const sw = workers.find((w) => w.url() === `${origin}/sw.js`);
  assert(sw, "expected activated /sw.js service worker");
  return await sw.evaluate(async (expectedOrigin: string) => {
    const shown: { title: string; options: unknown }[] = [];
    const opened: string[] = [];
    const navs: string[] = [];
    const swSelf = globalThis as unknown as {
      registration: {
        showNotification: (t: string, o?: unknown) => Promise<void>;
      };
      clients: {
        matchAll: () => Promise<
          {
            url: string;
            navigate: (u: string) => Promise<unknown>;
            focus: () => Promise<void>;
          }[]
        >;
        openWindow: (u: string) => Promise<null>;
      };
      dispatchEvent: (e: Event) => boolean;
    };
    const origShow = swSelf.registration.showNotification;
    const origMatch = swSelf.clients.matchAll;
    const origOpen = swSelf.clients.openWindow;
    swSelf.registration.showNotification = async (t, o) => {
      shown.push({ title: t, options: o });
    };
    swSelf.clients.matchAll = async () => [];
    swSelf.clients.openWindow = async (u: string) => {
      opened.push(u);
      return null;
    };
    try {
      const pending: Promise<unknown>[] = [];
      const pushEvent = new Event("push") as Event & {
        data: { json: () => unknown };
        waitUntil: (p: Promise<unknown>) => void;
      };
      pushEvent.data = {
        json: () => ({
          v: 1,
          kind: "pr-ready",
          title: "Ready to merge",
          body: "A pull request is ready to merge.",
          tag: "pr-ready:test",
          path: "/#merge/pull%3Agithub.com%3A1001%3A99",
          readyCount: 1,
        }),
      };
      pushEvent.waitUntil = (p) => pending.push(p);
      swSelf.dispatchEvent(pushEvent);
      await Promise.all(pending);

      const clickPending: Promise<unknown>[] = [];
      const clickEvent = new Event("notificationclick") as Event & {
        notification: { data: unknown; close: () => void };
        waitUntil: (p: Promise<unknown>) => void;
      };
      clickEvent.notification = {
        data: { path: "https://evil.example/steal" },
        close: () => undefined,
      };
      clickEvent.waitUntil = (p) => clickPending.push(p);
      swSelf.dispatchEvent(clickEvent);
      await Promise.all(clickPending);

      return { shown, opened, navs, expectedOrigin };
    } finally {
      swSelf.registration.showNotification = origShow;
      swSelf.clients.matchAll = origMatch;
      swSelf.clients.openWindow = origOpen;
    }
  }, origin);
}

test.skipIf(skipBrowser)(
  "Chromium toggles per-device Web Push, renews on visit, and signs out cleanly",
  async () => {
    using scratch = enrollmentScratch({ realTime: true });
    const harness = await openPushHarness(scratch);
    const { proxy, context, page1, pageErrors, fakeEndpoint } = harness;
    try {
      await openLiveHome(page1, proxy.origin);
      await waitForServiceWorkerReady(page1, proxy.origin);

      // Open Account and verify per-device switch + plain-word event kinds.
      await page1.getByRole("button", { name: /Profile for alice/ }).click();
      await page1
        .getByRole("dialog", { name: "Profile" })
        .getByRole("link", { name: "Account" })
        .click();
      const pushPanel = page1.locator(".push-panel");
      await pushPanel
        .getByRole("heading", { name: "Push notifications", exact: true })
        .waitFor({ timeout: 5_000 });

      for (const label of [
        "A decision waits for you",
        "An agent has questions for you",
        "Ready to merge",
        "A follow-up failed",
        "A result waits for approval",
        "A reviewer stops reporting",
      ]) {
        await pushPanel.getByText(label, { exact: true }).waitFor({
          timeout: 5_000,
        });
      }

      const toggle = pushPanel.getByRole("switch", {
        name: "Notify this device",
      });
      await toggle.waitFor({ state: "visible", timeout: 5_000 });
      await expect
        .poll(() => toggle.isDisabled(), { timeout: 5_000 })
        .toBe(false);
      expect(await toggle.isChecked()).toBe(false);

      // Flip switch ON -> Hub PushStore persists the subscription.
      await toggle.click();
      await expect
        .poll(
          () =>
            pushOf(harness.hub).store.countForViewer(
              "front:alice:40example.com",
            ),
          { timeout: 5_000 },
        )
        .toBe(1);
      // The switch follows the Hub's reply, which comes after its commit.
      await expect
        .poll(() => toggle.isChecked(), { timeout: 5_000 })
        .toBe(true);

      // Uncheck one event kind -> Hub PushStore updates eventKinds in place.
      await pushPanel.getByLabel("Ready to merge").click();
      await expect
        .poll(
          () =>
            pushOf(harness.hub)
              .store.findForViewerEndpoint(
                "front:alice:40example.com",
                fakeEndpoint,
              )
              ?.eventKinds.join(","),
          { timeout: 5_000 },
        )
        .toBe(
          "need-parked,followup-failed,publication-waiting,token-renewal,reviewer-silent,topic-questions",
        );

      // Flip switch OFF -> Hub PushStore deletes the subscription.
      await toggle.click();
      await expect
        .poll(
          () =>
            pushOf(harness.hub).store.countForViewer(
              "front:alice:40example.com",
            ),
          { timeout: 5_000 },
        )
        .toBe(0);

      // Sign out with the switch on: the device's notices end in the browser
      // and at the Hub before the gateway takes the person's access.
      await toggle.click();
      await expect
        .poll(() => toggle.isChecked(), { timeout: 5_000 })
        .toBe(true);
      // Opening any page of the dashboard is the visit that renews the device.
      const visit = page1.waitForRequest(
        (request) =>
          request.url().endsWith("/feed/push/config") &&
          (request.postData() ?? "").includes(fakeEndpoint),
        { timeout: 10_000 },
      );
      await page1.goto(`${proxy.origin}/#work`);
      await page1.reload({ waitUntil: "domcontentloaded" });
      expect((await (await visit).response())?.status()).toBe(200);
      await page1.goto(`${proxy.origin}/#account`);
      await expect
        .poll(() => toggle.isChecked(), { timeout: 5_000 })
        .toBe(true);
      await page1.getByRole("button", { name: /Profile for alice/ }).click();
      const profile = page1.getByRole("dialog", { name: "Profile" });
      await profile.getByRole("button", { name: "Sign out" }).click();
      await profile
        .getByText("This device gets no more notices.")
        .waitFor({ timeout: 5_000 });
      expect(
        pushOf(harness.hub).store.countForViewer("front:alice:40example.com"),
      ).toBe(0);
      await expect
        .poll(() => toggle.isChecked(), { timeout: 5_000 })
        .toBe(false);
      await profile.getByRole("button", { name: "Close profile" }).click();
      harness.setSignedIn(false);
      expect((await context.request.get(proxy.origin)).status()).toBe(403);
      await keepReadyPull(harness.hub, scratch.clock.now(), {
        prNumber: 98,
        headSha: "d".repeat(40),
        repository: WIDGETS,
      });
      await pushOf(harness.hub).flush();
      expect(harness.deliveries).toBe(0);
      expect(pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  },
  60_000,
);

test.skipIf(skipBrowser)(
  "Chromium syncs ready-to-merge badge across two windows without stale peer repaints clearing it",
  async () => {
    using scratch = enrollmentScratch({ realTime: true });
    const harness = await openPushHarness(scratch);
    const { proxy, context, page1, pageErrors } = harness;
    let releasePage2Changes: (() => void) | undefined;
    try {
      await openLiveHome(page1, proxy.origin);

      // Open a second window whose long-poll /feed/changes requests are held
      // silent once live, proving page2's title and app icon badge update
      // solely via BroadcastChannel from page1 and stay aligned when cleared.
      const page2 = await context.newPage();
      page2.on("pageerror", (err) => pageErrors.push(err.message));
      const holdPage2Changes = new Promise<void>((resolve) => {
        releasePage2Changes = resolve;
      });
      let page2BlockedLongPolls = 0;
      let page2Live = false;
      let page2ChangesAfterLive = 0;
      await page2.route("**/feed/changes", async (route) => {
        const body = route.request().postDataJSON() as {
          payload?: { waitMs?: number };
        } | null;
        if (page2Live || (body?.payload?.waitMs ?? 0) > 0) {
          page2BlockedLongPolls += 1;
          await holdPage2Changes;
          await route.abort("aborted").catch(() => undefined);
          return;
        }
        await route.continue();
      });
      page2.on("response", (res) => {
        if (page2Live && res.url().includes("/feed/changes")) {
          page2ChangesAfterLive += 1;
        }
      });
      await page2.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
      await page2
        .getByText("Live", { exact: true })
        .waitFor({ timeout: 10_000 });
      page2Live = true;
      await expect
        .poll(() => page2BlockedLongPolls, { timeout: 5_000 })
        .toBeGreaterThanOrEqual(1);

      await keepReadyPull(harness.hub, scratch.clock.now(), {
        prNumber: 99,
        headSha: "c".repeat(40),
        repository: WIDGETS,
      });
      await expect
        .poll(() => page1.evaluate(() => document.title), { timeout: 10_000 })
        .toBe("(1) Jig");
      await expect
        .poll(() => page2.evaluate(() => document.title), { timeout: 10_000 })
        .toBe("(1) Jig");
      expect(page2ChangesAfterLive).toBe(0);

      // A UI repaint on the slower peer (navigating tabs while its own feed is
      // still behind) must not clobber either window's title or app icon badge.
      await page2.goto(`${proxy.origin}/#queue`);
      await page2
        .getByRole("heading", { name: "Queue", exact: true })
        .waitFor({ timeout: 5_000 });
      expect(await page1.evaluate(() => document.title)).toBe("(1) Jig");
      expect(await page2.evaluate(() => document.title)).toBe("(1) Jig");

      const badgeAfterReady1 = await page1.evaluate(
        () => window.__badgeCalls ?? [],
      );
      const badgeAfterReady2 = await page2.evaluate(
        () => window.__badgeCalls ?? [],
      );
      expect(badgeAfterReady1[badgeAfterReady1.length - 1]).toBe(1);
      expect(badgeAfterReady2[badgeAfterReady2.length - 1]).toBe(1);

      // Mark PR no longer ready (unresolved thread / no readiness) -> both windows clear to 0.
      await keepPull(
        harness.hub,
        scratch.clock.now() + 1_000,
        { coverage: "complete", events: [] },
        {
          repository: WIDGETS,
          facts: {
            prNumber: 99,
            headSha: "c".repeat(40),
            unresolvedThreadCount: 1,
          },
        },
      );
      await expect
        .poll(() => page1.evaluate(() => document.title), { timeout: 10_000 })
        .toBe("Jig");
      await expect
        .poll(() => page2.evaluate(() => document.title), { timeout: 10_000 })
        .toBe("Jig");
      expect(page2ChangesAfterLive).toBe(0);
      const badgeAfterClear1 = await page1.evaluate(
        () => window.__badgeCalls ?? [],
      );
      const badgeAfterClear2 = await page2.evaluate(
        () => window.__badgeCalls ?? [],
      );
      expect(badgeAfterClear1[badgeAfterClear1.length - 1]).toBe("clear");
      expect(badgeAfterClear2[badgeAfterClear2.length - 1]).toBe("clear");
      releasePage2Changes?.();
      await page2.close();
      expect(pageErrors).toEqual([]);
    } finally {
      releasePage2Changes?.();
      await harness.close();
    }
  },
  60_000,
);

test.skipIf(skipBrowser)(
  "Chromium guards service-worker push clicks and hides push when VAPID is absent",
  async () => {
    using scratch = enrollmentScratch({ realTime: true });
    using scratchOff = enrollmentScratch({ realTime: true });
    const harness = await openPushHarness(scratch);
    const { proxy, context, page1, pageErrors } = harness;
    try {
      await openLiveHome(page1, proxy.origin);
      await waitForServiceWorkerReady(page1, proxy.origin);

      // Verify real activated /sw.js handles `push` and rejects cross-origin `notificationclick`.
      const swResult = await evaluateServiceWorkerPushAndClick(
        context,
        proxy.origin,
      );
      expect(swResult.shown).toHaveLength(1);
      expect(swResult.shown[0]?.title).toBe("Ready to merge");
      expect(swResult.opened).toEqual([`${proxy.origin}/`]);

      // Leave the old page before switching Hubs so its reconnecting loop
      // cannot race with the fresh Hub's push.config response.
      await page1.goto("about:blank");
      await harness.switchToNoVapidHub(scratchOff);

      const answered = page1.waitForResponse(
        (response) => new URL(response.url()).pathname === PUSH_CONFIG_PATH,
        { timeout: 10_000 },
      );
      await page1.goto(`${proxy.origin}/#account`, {
        waitUntil: "domcontentloaded",
      });
      await page1
        .getByText("Live", { exact: true })
        .waitFor({ timeout: 10_000 });
      await answered;
      // A Hub that cannot send shows nothing that cannot work.
      await page1
        .locator(".push-panel")
        .waitFor({ state: "hidden", timeout: 10_000 });
      expect(pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  },
  60_000,
);

/** What the installed worker shows for a notice as the Hub sent it, and the
 * address that a press opens while no window of Jig is there. */
async function pressInWorker(
  context: BrowserContext,
  origin: string,
  notice: PushNotificationPayload,
) {
  const worker = context
    .serviceWorkers()
    .find((found) => found.url() === `${origin}/sw.js`);
  assert(worker, "expected activated /sw.js service worker");
  return await worker.evaluate(async (payload) => {
    interface Shown {
      readonly title: string;
      readonly body: string;
      readonly data: unknown;
    }
    const scope = globalThis as unknown as {
      registration: {
        showNotification(
          title: string,
          options: Omit<Shown, "title">,
        ): Promise<void>;
      };
      clients: { openWindow(url: string): Promise<null> };
      dispatchEvent(event: Event): boolean;
    };
    const shown: Shown[] = [];
    const opened: string[] = [];
    scope.registration.showNotification = async (title, { body, data }) => {
      shown.push({ title, body, data });
    };
    scope.clients.openWindow = async (url) => {
      opened.push(url);
      return null;
    };
    const run = async (type: string, fields: object) => {
      const pending: Promise<unknown>[] = [];
      const waitUntil = (work: Promise<unknown>) => pending.push(work);
      scope.dispatchEvent(
        Object.assign(new Event(type), { ...fields, waitUntil }),
      );
      await Promise.all(pending);
    };
    await run("push", { data: { json: () => payload } });
    await run("notificationclick", {
      notification: { data: shown[0]?.data, close: () => undefined },
    });
    return { shown, opened };
  }, notice);
}

test.skipIf(skipBrowser)(
  "the Inbox says once that questions can notify this device, and a press on such a notice opens them with the app closed",
  async () => {
    using scratch = enrollmentScratch({ realTime: true });
    const harness = await openPushHarness(scratch);
    const { proxy, context, page1, pageErrors, delivered, hub } = harness;
    const stored = () =>
      pushOf(hub).store.findForViewerEndpoint(
        "front:alice:40example.com",
        harness.fakeEndpoint,
      )?.eventKinds;
    const picture = async (page: Page, name: string) => {
      const folder = process.env.PICS;
      if (folder) await page.screenshot({ path: join(folder, `${name}.png`) });
    };
    try {
      await openLiveHome(page1, proxy.origin);
      await waitForServiceWorkerReady(page1, proxy.origin);
      await page1.goto(`${proxy.origin}/#account`);
      const panel = page1.locator(".push-panel");
      const toggle = panel.getByRole("switch", { name: "Notify this device" });
      const kind = panel.getByLabel("An agent has questions for you");
      await expect
        .poll(() => toggle.isEnabled(), { timeout: 5_000 })
        .toBe(true);
      // A device from before this kind: it has the others and not this one.
      await kind.click();
      await toggle.click();
      await expect.poll(stored, { timeout: 5_000 }).toHaveLength(6);
      expect(stored()).not.toContain("topic-questions");

      const page = { ...(await browser(hub)), Origin: proxy.origin };
      const wish = issue("agent", { forAgent: AGENT });
      const { payload } = await tokens(hub, page, "issue", wish);
      const agent = bearer(payload.token);
      const topic = await newTopic(hub, agent);
      const lead = await asked(hub, agent, topic, questions(1));
      await page1.goto(`${proxy.origin}/#inbox`);
      await page1.reload({ waitUntil: "domcontentloaded" });
      const line = page1.locator(".question-offer");
      await line.waitFor({ timeout: 10_000 });
      await picture(page1, "inbox-line-390");
      await page1.setViewportSize({ width: 1280, height: 800 });
      await picture(page1, "inbox-line-1280");
      await line.getByRole("link").click();
      await kind.waitFor({ timeout: 5_000 });
      await picture(page1, "settings-1280");
      await page1.setViewportSize({ width: 390, height: 844 });
      await kind.scrollIntoViewIfNeeded();
      await picture(page1, "settings-390");
      expect(delivered).toEqual([]);
      await kind.click();
      await expect
        .poll(stored, { timeout: 5_000 })
        .toContain("topic-questions");
      await page1.goto(`${proxy.origin}/#inbox`);
      await page1.reload({ waitUntil: "domcontentloaded" });
      await page1.getByText("Which way for Q1?").first().waitFor();
      expect(await line.isVisible()).toBe(false);

      await page1.close();
      await asked(hub, agent, lead, questions(3, 2));
      await expect.poll(() => delivered.length, { timeout: 10_000 }).toBe(1);
      const [notice] = delivered;
      assert(notice);
      const { shown, opened } = await pressInWorker(
        context,
        proxy.origin,
        notice,
      );
      expect(shown).toMatchObject([
        { title: "3 questions wait", body: "Open Jig to read them." },
      ]);
      expect(opened).toEqual([`${proxy.origin}/#inbox?tab=decisions`]);
      for (const width of [390, 1280]) {
        const page = await context.newPage();
        page.on("pageerror", (err) => pageErrors.push(err.message));
        await page.setViewportSize({ width, height: 844 });
        await page.goto(opened[0] ?? "", { waitUntil: "domcontentloaded" });
        for (const name of ["Q1", "Q2", "Q3", "Q4"])
          await page
            .getByText(`Which way for ${name}?`)
            .first()
            .waitFor({ timeout: 10_000 });
        await picture(page, `after-press-${width}`);
        await page.close();
      }
      expect(pageErrors).toEqual([]);
    } finally {
      await harness.close();
    }
  },
  60_000,
);
