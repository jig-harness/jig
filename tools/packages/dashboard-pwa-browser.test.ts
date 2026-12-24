// Scope: real Chromium verification of Relay's installable PWA shell,
// safe-area layout at 390 px portrait and landscape, cache-safe service
// worker, offline fallback and server kill switch through Hub and front.
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { BrowserWindow, HTMLElement } from "happy-dom";
import { chromium, type Page } from "playwright-core";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { buildPackage } from "./build-package.ts";
import {
  browserLaunchOptions,
  type BrowserNavigator,
  changedRelay,
  openRelayStack,
  openServeProxy,
} from "./dashboard-pwa-fixture.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import { terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  HIDDEN,
  ISSUE,
  keepIssue,
  SECRETS,
  storeRunningAttempts,
} from "./hub-work-fixture.ts";

// Callbacks passed to `page.evaluate` run in Chromium, not Bun.
declare const document: BrowserWindow["document"];
declare const window: BrowserWindow;
declare const getComputedStyle: BrowserWindow["getComputedStyle"];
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
declare const caches: {
  keys(): Promise<string[]>;
  open(name: string): Promise<{
    keys(): Promise<readonly { url: string }[]>;
    match(url: string): Promise<{ text(): Promise<string> } | undefined>;
  }>;
};

const ROOT = join(import.meta.dirname, "../..");

function storedViewExists(): Promise<boolean> {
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

function storedWorkChoices(): Promise<boolean> {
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
 * The page writes what it keeps at most every 10 seconds. */
async function untilStored(
  page: Page,
  stored: () => Promise<boolean>,
): Promise<void> {
  const by = Date.now() + 15_000;
  while (Date.now() < by && !(await page.evaluate(stored))) await Bun.sleep(50);
  expect(await page.evaluate(stored)).toBe(true);
}

async function phonePictures(page: Page) {
  const dir = process.env.JIG_PWA_SCREENSHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: join(dir, `saved-${colorScheme}.png`) });
  }
}

test.skipIf(skipsOnWindows("file-system", "front uses a Unix socket"))(
  "Chromium installs Relay, respects safe areas at 390 px, serves offline fallback, and obeys server worker kill switch",
  async () => {
    await prepareProtocol();
    using scratch = enrollmentScratch({ realTime: true });
    using scratch2 = enrollmentScratch({ realTime: true });
    using upgrade = enrollmentScratch({ realTime: true });
    using resume = enrollmentScratch({ realTime: true });
    using broken = enrollmentScratch({ realTime: true });
    const relayDir = join(scratch.directory, "relay");
    const { digest } = await buildPackage(ROOT, "packages/app", relayDir);
    const relay = loadRelay(relayDir, digest);

    let assetsSocket = "";
    let feedSocket = "";
    let mayUpdateWorker = true;
    let delayInstall = false;
    const slowShellFiles = new Set<string>();
    const proxy = await openServeProxy(
      () => assetsSocket,
      () => feedSocket,
      () => mayUpdateWorker,
      undefined,
      {
        responseDelay(path, headers) {
          if (
            !delayInstall ||
            headers["x-jig-relay-shell"] !== "1" ||
            (path !== "/relay.html" && path !== "/relay.js")
          )
            return 0;
          slowShellFiles.add(path);
          return 6_400;
        },
      },
    );
    const serve = async (
      target: typeof scratch,
      build: typeof relay,
      enabled = true,
    ) => {
      const stack = await openRelayStack(target, proxy.origin, build, enabled);
      assetsSocket = stack.assets.socketPath;
      feedSocket = stack.feed.socketPath;
      return stack;
    };
    let stack = await serve(scratch, relay);
    await stack.hub.admin.allowViewer({
      ...terms,
      workIdentities: [{ source: FORGE, id: "person-1" }],
    });
    const now = scratch.clock.now();
    await keepIssue(stack.hub, ISSUE, now, {
      title: "Fix the widget",
      assignee: "person-1",
      workflowState: "in-progress",
    });
    await keepIssue(stack.hub, `issue:${FORGE}:1001:99`, now + 1, {
      title: "Teammate newest task",
      assignee: "other",
      workflowState: "in-progress",
    });
    storeRunningAttempts(stack.hub, [ISSUE, `issue:${FORGE}:1001:99`], now);
    const replace = async (target: typeof scratch, build: typeof relay) => {
      await stack.stopHub();
      stack.close();
      stack = await serve(target, build);
    };

    const context = await chromium.launchPersistentContext(
      join(scratch.directory, "chrome-profile"),
      {
        ...browserLaunchOptions(),
        headless: true,
        viewport: { width: 390, height: 844 },
        timezoneId: "UTC",
        isMobile: true,
        hasTouch: true,
      },
    );
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      const cdp = await context.newCDPSession(page);
      let safeArea = true;
      try {
        await cdp.send(
          "Emulation.setSafeAreaInsetsOverride" as never,
          { insets: { top: 47, bottom: 34, left: 0, right: 0 } } as never,
        );
      } catch {
        safeArea = false;
      }

      await page.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
      await page
        .getByRole("heading", { name: "All work", exact: true })
        .waitFor({ timeout: 10_000 });
      await page
        .getByText("Live", { exact: true })
        .waitFor({ timeout: 10_000 });

      const manifest = await cdp.send("Page.getAppManifest");
      const installErrors = await cdp.send("Page.getInstallabilityErrors");
      expect(manifest.errors).toEqual([]);
      expect(installErrors.installabilityErrors).toEqual([]);

      const sw = await page.evaluate(async () => {
        const reg = await (navigator as unknown as BrowserNavigator)
          .serviceWorker.ready;
        const worker = reg.active;
        // Per the Service Workers spec, `ready` resolves as soon as `active` is
        // set in state "activating", before `activate`'s waitUntil() finishes.
        // The wait ends after 10 s, and a worker still activating then fails
        // the state check below.
        if (worker && worker.state === "activating") {
          await new Promise<void>((resolve) => {
            const done = () => {
              clearTimeout(end);
              worker.removeEventListener("statechange", onChange);
              resolve();
            };
            const onChange = () => {
              if (worker.state !== "activating") done();
            };
            const end = setTimeout(done, 10_000);
            worker.addEventListener("statechange", onChange);
            onChange();
          });
        }
        const names = await caches.keys();
        const cached: string[] = [];
        let personal = false;
        for (const name of names) {
          const bucket = await caches.open(name);
          for (const req of await bucket.keys()) {
            const body = await (await bucket.match(req.url))?.text();
            personal ||= /Fix the widget|alice@example\.com/.test(body ?? "");
            cached.push(
              new URL(req.url).pathname.replace(
                /^\/relay-build\/jig-relay-[a-f0-9]{24}/,
                "",
              ),
            );
          }
        }
        return {
          script: worker?.scriptURL,
          state: worker?.state,
          cached: cached.sort(),
          personal,
        };
      });
      expect(sw.script).toBe(`${proxy.origin}/sw.js`);
      expect(sw.state).toBe("activated");
      expect(sw.personal).toBe(false);
      expect(sw.cached).toEqual([
        "/apple-touch-icon.png",
        "/favicon.svg",
        "/icon-192.png",
        "/icon-512.png",
        "/icon-maskable-512.png",
        "/license.third-party.txt",
        "/manifest.webmanifest",
        "/manrope.ttf",
        "/relay.html",
        "/relay.js",
        "/styles.css",
      ]);

      const portrait = await page.evaluate(() => {
        const bar = document.querySelector(".app-bar") as HTMLElement;
        const skip = document.querySelector(".skip-link") as HTMLElement;
        const nav = document.querySelector(".relay-nav") as HTMLElement;
        const tab = nav.querySelector("a") as HTMLElement;
        return {
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          skipBottom: skip.getBoundingClientRect().bottom,
          barPadTop: getComputedStyle(bar).paddingTop,
          navPadBottom: getComputedStyle(nav).paddingBottom,
          tabBottom: tab.getBoundingClientRect().bottom,
        };
      });
      expect(portrait.overflow).toBe(false);
      expect(portrait.skipBottom).toBeLessThanOrEqual(0);
      if (safeArea) {
        expect(portrait.barPadTop).toBe("47px");
        expect(portrait.navPadBottom).toBe("34px");
        expect(portrait.tabBottom).toBeLessThanOrEqual(844 - 34 + 1);
      }

      // Reach every primary section and Account (showing viewer sign-in).
      for (const [tab, heading] of [
        ["Merge", "Ready to merge"],
        ["Inbox", "Inbox"],
        ["Queue", "Queue"],
        ["Health", "Health"],
      ] as const) {
        await page
          .locator(".relay-nav")
          .getByRole("link", { name: new RegExp(`^${tab}`) })
          .click();
        await page
          .getByRole("heading", { level: 1, name: new RegExp(`^${heading}`) })
          .waitFor({ timeout: 5_000 });
      }
      await page.getByRole("button", { name: /Profile for alice/ }).click();
      await page
        .getByRole("dialog", { name: "Profile" })
        .getByRole("link", { name: "Account" })
        .click();
      await page
        .getByRole("heading", { name: "Account", exact: true })
        .waitFor({ timeout: 5_000 });
      await page.getByRole("button", { name: /Session and access/ }).click();
      await page
        .getByText("Access gateway", { exact: true })
        .waitFor({ timeout: 5_000 });

      // Landscape 844x390 safe-area insets.
      await page.setViewportSize({ width: 844, height: 390 });
      if (safeArea) {
        await cdp.send(
          "Emulation.setSafeAreaInsetsOverride" as never,
          { insets: { top: 0, bottom: 21, left: 47, right: 47 } } as never,
        );
      }
      const landscape = await page.evaluate(() => {
        const nav = document.querySelector(".relay-nav") as HTMLElement;
        const first = nav.querySelector("a") as HTMLElement;
        const last = nav.querySelector("a:last-child") as HTMLElement;
        return {
          overflow: document.documentElement.scrollWidth > window.innerWidth,
          left: first.getBoundingClientRect().left,
          right: last.getBoundingClientRect().right,
          bottom: first.getBoundingClientRect().bottom,
        };
      });
      expect(landscape.overflow).toBe(false);
      if (safeArea) {
        expect(landscape.left).toBeGreaterThanOrEqual(46);
        expect(landscape.right).toBeLessThanOrEqual(844 - 46);
        expect(landscape.bottom).toBeLessThanOrEqual(390 - 20);
      }

      // Reopen the last confirmed view with no network at all.
      await untilStored(page, storedViewExists);
      await page.goto(`${proxy.origin}/#work`);
      await page.getByText("Fix the widget", { exact: true }).waitFor();
      const whose = page.getByRole("combobox", { name: "Whose work" });
      await whose.selectOption("Everyone");
      await page.getByText("Teammate newest task", { exact: true }).waitFor();
      await whose.selectOption("Mine");
      await page.getByRole("radio", { name: "Being worked on 1" }).waitFor();
      expect(
        await page.getByText("Teammate newest task", { exact: true }).count(),
      ).toBe(0);
      await untilStored(page, storedWorkChoices);
      await page.goto("about:blank");
      await page.setViewportSize({ width: 390, height: 844 });
      await context.setOffline(true);
      // Chromium may still call itself online here, as it does on an interface
      // that is up with nothing behind it. The page has to find out by asking.
      const connectionWakes = Bun.sleep(4_000);
      const saved = await page.goto(`${proxy.origin}/`, {
        waitUntil: "domcontentloaded",
      });
      expect(saved?.status()).toBe(200);
      await page
        .getByText("Fix the widget", { exact: true })
        .waitFor({ timeout: 5_000 });
      expect(
        await page.getByText("Teammate newest task", { exact: true }).count(),
      ).toBe(0);
      await page.getByText(/Work saved .+ ago/).waitFor();
      await whose.selectOption("Everyone");
      await page.getByText("Teammate newest task", { exact: true }).waitFor();
      await whose.selectOption("Mine");
      await page.getByRole("radio", { name: /^Queue/ }).focus();
      await page.keyboard.press("Space");
      await page
        .getByText("This Work choice can’t be shown offline.")
        .waitFor();
      await page.getByRole("radio", { name: /^Being worked on/ }).focus();
      await page.keyboard.press("Space");
      await page.getByText("Fix the widget", { exact: true }).waitFor();
      await page.getByText(/as of \d\d:\d\d/).waitFor();
      await page.getByText(/Can’t reach Jig/).waitFor();
      expect(
        await page
          .getByRole("button", { name: /^(merge|dispatch|approve)$/i })
          .count(),
      ).toBe(0);
      await phonePictures(page);
      expect(saved?.headers()["content-security-policy"]).toContain(
        "frame-ancestors 'none'",
      );
      expect(
        await page.evaluate(() => {
          const script = document.createElement("script");
          script.textContent = "document.body.dataset.inlineRan = 'yes'";
          document.head.append(script);
          document.body.setAttribute("data-offline-start", "yes");
          return document.body.getAttribute("data-inline-ran");
        }),
      ).toBeNull();
      await connectionWakes;
      await context.setOffline(false);
      await page.getByText("Live", { exact: true }).waitFor();
      expect(
        await page.locator("body").getAttribute("data-offline-start"),
      ).toBe("yes");

      const tokenPage = await context.newPage();
      const tokenReply = await tokenPage.goto(
        `${proxy.origin}/?token=browser-test`,
      );
      expect(tokenReply?.fromServiceWorker()).toBe(false);
      await tokenPage.close();

      await page.getByRole("button", { name: /Profile for alice/ }).click();
      await page.getByRole("button", { name: "Sign out", exact: true }).click();
      await page
        .getByText(/sign out at your organization’s access gateway/)
        .waitFor();
      await page.goto("about:blank");
      await context.setOffline(true);
      const signedOut = await page.goto(`${proxy.origin}/`, {
        waitUntil: "domcontentloaded",
      });
      expect(signedOut?.fromServiceWorker()).toBe(true);
      await page
        .getByRole("heading", { name: "All work", exact: true })
        .waitFor();
      expect(
        await page.getByText("Fix the widget", { exact: true }).count(),
      ).toBe(0);
      expect(await page.evaluate(storedViewExists)).toBe(false);
      await context.setOffline(false);

      await page.goto("about:blank");
      delayInstall = true;
      await replace(
        upgrade,
        changedRelay(relay, 'document.body.dataset.relayVersion = "updated";'),
      );
      const openedAt = Date.now();
      await page.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
      expect(
        await page.locator("body").getAttribute("data-relay-version"),
      ).toBeNull();
      await page.waitForFunction(
        () => document.body.getAttribute("data-relay-version") === "updated",
        undefined,
        { timeout: 28_000 },
      );
      expect(Date.now() - openedAt).toBeGreaterThanOrEqual(12_800);
      delayInstall = false;
      expect([...slowShellFiles].sort()).toEqual(["/relay.html", "/relay.js"]);
      const scriptSrc = await page.locator("script[src]").getAttribute("src");
      const styleHref = await page
        .locator('link[rel="stylesheet"]')
        .getAttribute("href");
      expect(scriptSrc?.split("/").slice(0, -1)).toEqual(
        styleHref?.split("/").slice(0, -1),
      );
      expect(scriptSrc).toContain("/relay-build/");

      // A page the phone kept in memory takes a release made while it was away.
      // With a query it comes from the Hub, so no opening window helps it.
      const kept = await context.newPage();
      await kept.addInitScript(() => {
        const real = Date.now;
        Date.now = () =>
          real() + Number(document.body?.getAttribute("data-away-ms") ?? 0);
      });
      await kept.goto(`${proxy.origin}/?kept=1`);
      await kept.getByText("Live", { exact: true }).waitFor();
      await replace(
        resume,
        changedRelay(relay, 'document.body.dataset.relayVersion = "resumed";'),
      );
      await kept.evaluate(() => {
        for (const state of ["hidden", "visible"]) {
          Object.defineProperty(document, "visibilityState", {
            configurable: true,
            value: state,
          });
          document.dispatchEvent(new window.Event("visibilitychange"));
          document.body.setAttribute("data-away-ms", "7200000");
        }
      });
      await kept.waitForFunction(
        () => document.body.getAttribute("data-relay-version") === "resumed",
        undefined,
        { timeout: 10_000 },
      );
      await kept.close();

      await page.goto("about:blank");
      await replace(broken, changedRelay(relay, "const = ;"));
      const scriptError = page.waitForEvent("pageerror", { timeout: 10_000 });
      await page.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
      expect((await scriptError).message).toContain("Unexpected token");
      expect(await page.locator("#relay").textContent()).toBe("");
      // The active worker must be able to recover this page even if the
      // browser's worker-script update has not succeeded.
      mayUpdateWorker = false;

      const firstBrowser = await chromium.launch(browserLaunchOptions());
      try {
        const first = await firstBrowser.newPage();
        await stack.stopHub();
        const offline = await first.goto(`${proxy.origin}/`, {
          waitUntil: "domcontentloaded",
        });
        expect(offline?.status()).toBe(502);
        expect(offline?.headers().refresh).toBe("3");

        // Server kill-switch: new Hub with serviceWorker: false unregisters and clears caches.
        stack.close();
        stack = await serve(scratch2, relay, false);
        await first
          .getByRole("heading", { name: "All work", exact: true })
          .waitFor({ timeout: 10_000 });
      } finally {
        await firstBrowser.close();
      }

      await page.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
      await page
        .getByRole("heading", { name: "All work", exact: true })
        .waitFor({ timeout: 10_000 });
      await page
        .getByText("Live", { exact: true })
        .waitFor({ timeout: 10_000 });
      let state = { regs: -1, caches: -1 };
      for (let i = 0; i < 40; i++) {
        state = await page.evaluate(async () => ({
          regs: (
            await (
              navigator as unknown as BrowserNavigator
            ).serviceWorker.getRegistrations()
          ).length,
          caches: (await caches.keys()).length,
        }));
        if (state.regs === 0 && state.caches === 0) break;
        await Bun.sleep(100);
      }
      expect(state).toEqual({ regs: 0, caches: 0 });
      // The old worker serves this page until it closes: an icon it fetches
      // now must not bring the deleted cache back.
      const after = await page.evaluate(async () => {
        await (await fetch("/favicon.svg")).text();
        return (await caches.keys()).length;
      });
      expect(after).toBe(0);
    } finally {
      await context.close();
      stack.close();
      await stack.stopHub();
      proxy.close();
    }
  },
  90_000,
);

test.skipIf(skipsOnWindows("file-system", "front uses a Unix socket"))(
  "Chromium waits for the gateway viewer before showing saved Work",
  async () => {
    await prepareProtocol();
    using scratch = enrollmentScratch({ realTime: true });
    const dir = join(scratch.directory, "relay");
    const { digest } = await buildPackage(ROOT, "packages/app", dir);
    let assetsSocket = "";
    let feedSocket = "";
    let gatewayViewer = "alice@example.com";
    const proxy = await openServeProxy(
      () => assetsSocket,
      () => feedSocket,
      () => true,
      undefined,
      {
        gatewayViewer: () => gatewayViewer,
        responseDelay: (path, headers) =>
          path === "/feed/hello" &&
          headers["tailscale-user-login"] === "bob@example.com"
            ? 4_000
            : 0,
      },
    );
    try {
      const stack = await openRelayStack(
        scratch,
        proxy.origin,
        loadRelay(dir, digest),
        false,
      );
      try {
        assetsSocket = stack.assets.socketPath;
        feedSocket = stack.feed.socketPath;
        await stack.hub.admin.allowViewer({
          ...terms,
          workIdentities: [{ source: FORGE, id: "person-1" }],
        });
        await stack.hub.admin.allowViewer({
          ...terms,
          viewer: "front:bob@example.com",
          repositories: [SECRETS.repoId],
        });
        const now = scratch.clock.now();
        await keepIssue(stack.hub, ISSUE, now, {
          title: "Fix the widget",
          assignee: "person-1",
          workflowState: "in-progress",
        });
        await keepIssue(stack.hub, `issue:${FORGE}:1001:99`, now + 1, {
          title: "Teammate newest task",
          assignee: "other",
          workflowState: "in-progress",
        });
        await keepIssue(stack.hub, HIDDEN, now + 2, {
          title: "Bob’s work",
          assignee: "person-2",
          workflowState: "in-progress",
        });
        storeRunningAttempts(
          stack.hub,
          [ISSUE, `issue:${FORGE}:1001:99`, HIDDEN],
          now,
        );

        await using browser = await chromium.launch(browserLaunchOptions());
        const context = await browser.newContext({
          viewport: { width: 390, height: 844 },
          serviceWorkers: "block",
        });
        const page = await context.newPage();
        const address = `${proxy.origin}/#work`;
        const priorTitles = ["Fix the widget", "Teammate newest task"];
        const priorRows = page.getByText(/Fix the widget|Teammate newest task/);

        await page.goto(address);
        await page.getByText("Fix the widget", { exact: true }).waitFor();
        const whose = page.getByRole("combobox", { name: "Whose work" });
        await whose.selectOption("Everyone");
        await page.getByText("Teammate newest task", { exact: true }).waitFor();
        await whose.selectOption("Mine");
        await untilStored(page, storedViewExists);
        await untilStored(page, storedWorkChoices);
        await page.goto("about:blank");

        gatewayViewer = "bob@example.com";
        await page.addInitScript((titles) => {
          // The records also hold what came and went before this callback.
          new window.MutationObserver((records) => {
            const texts = records.flatMap((record) => [
              record.oldValue,
              record.target.nodeValue,
              ...[...record.addedNodes, ...record.removedNodes].map(
                (node) => node.textContent,
              ),
            ]);
            if (titles.some((title) => texts.some((t) => t?.includes(title))))
              document.documentElement.dataset.priorWorkShown = "yes";
          }).observe(document, {
            subtree: true,
            childList: true,
            characterData: true,
            characterDataOldValue: true,
          });
        }, priorTitles);
        const priorShown = () =>
          page.locator("html").getAttribute("data-prior-work-shown");
        const isHello = (request: { url(): string }) =>
          new URL(request.url()).pathname === "/feed/hello";
        let bobAnswered = false;
        page.on("response", (response) => {
          bobAnswered ||= isHello(response);
        });
        const hello = page.waitForRequest(isHello);
        await page.goto(address, { waitUntil: "domcontentloaded" });
        await hello;
        await page.getByText(/^Connecting(?: · as of .+)?$/).waitFor();
        expect(await priorRows.count()).toBe(0);
        await page.getByText("Waiting for Jig.", { exact: true }).waitFor();
        // Alice's list is still there to be shown, and never was.
        expect(await page.evaluate(storedWorkChoices)).toBe(true);
        expect(await priorShown()).toBeNull();
        expect(bobAnswered).toBe(false);
        await page.getByText("Live", { exact: true }).waitFor();
        await page.getByText("Bob’s work", { exact: true }).first().waitFor();
        expect(await priorRows.count()).toBe(0);
        expect(await priorShown()).toBeNull();
      } finally {
        stack.close();
        await stack.stopHub();
      }
    } finally {
      proxy.close();
    }
  },
  90_000,
);
