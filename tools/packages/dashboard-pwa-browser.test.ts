// Scope: real Chromium verification of Relay's installable PWA shell,
// safe-area layout at 390 px portrait and landscape, cache-safe service
// worker, offline fallback and server kill switch through Hub and front.
import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { join } from "node:path";
import type { BrowserWindow, HTMLElement } from "happy-dom";
import { chromium, type Page } from "playwright-core";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { createFront } from "../../packages/front/src/front.ts";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { buildPackage } from "./build-package.ts";
import { enrollmentScratch, FRONT_SECRET } from "./hub-enrollment-fixture.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import { ISSUE, keepIssue, openWork } from "./hub-work-fixture.ts";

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
interface BrowserServiceWorker {
  readonly scriptURL: string;
  readonly state: string;
  addEventListener(type: "statechange", listener: () => void): void;
  removeEventListener(type: "statechange", listener: () => void): void;
}
interface BrowserNavigator {
  readonly serviceWorker: {
    readonly ready: Promise<{
      readonly active: BrowserServiceWorker | null;
    }>;
    getRegistrations(): Promise<readonly unknown[]>;
  };
}

const ROOT = join(import.meta.dirname, "../..");

function browserLaunchOptions() {
  const configured =
    process.env.JIG_TEST_CHROMIUM ??
    process.env.JIG_CHROMIUM ??
    Bun.which("google-chrome") ??
    Bun.which("chromium");
  if (configured && existsSync(configured))
    return { executablePath: configured };
  return existsSync("/opt/google/chrome/chrome")
    ? { channel: "chrome" as const }
    : { executablePath: chromium.executablePath() };
}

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

async function phonePictures(page: Page) {
  const dir = process.env.JIG_PWA_SCREENSHOTS;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  for (const colorScheme of ["dark", "light"] as const) {
    await page.emulateMedia({ colorScheme });
    await page.screenshot({ path: join(dir, `saved-${colorScheme}.png`) });
  }
}

async function openServeProxy(
  assetsSocket: () => string,
  feedSocket: () => string,
  mayUpdateWorker: () => boolean,
) {
  const server = createServer((incoming, reply) => {
    if (incoming.headers["service-worker"] === "script" && !mayUpdateWorker()) {
      reply.writeHead(503);
      reply.end();
      return;
    }
    const headers: Record<string, string> = {};
    for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
      const k = incoming.rawHeaders[i]?.toLowerCase() ?? "";
      const v = incoming.rawHeaders[i + 1] ?? "";
      if (k && k !== "host" && k !== "connection") headers[k] = v;
    }
    headers["x-forwarded-host"] = incoming.headers.host ?? "";
    headers["tailscale-user-login"] = "alice@example.com";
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

function changedRelay(
  relay: ReturnType<typeof loadRelay>,
  script: string,
): ReturnType<typeof loadRelay> {
  const file = (path: string) => Buffer.from(relay.get(path) ?? []).toString();
  const integrity = (text: string) =>
    `sha256-${createHash("sha256").update(text).digest("base64")}`;
  const oldApp = file("/relay.js");
  const oldPage = file("/relay.html");
  const app = `${oldApp}\n${script}\n`;
  const page = oldPage.replace(integrity(oldApp), integrity(app));
  const digest = createHash("sha256").update(app).digest("hex").slice(0, 24);
  const worker = file("/sw.js")
    .replaceAll(integrity(oldApp), integrity(app))
    .replaceAll(integrity(oldPage), integrity(page))
    .replace(/jig-relay-[a-f0-9]{24}/, `jig-relay-${digest}`);
  return new Map(relay)
    .set("/relay.js", Buffer.from(app))
    .set("/relay.html", Buffer.from(page))
    .set("/sw.js", Buffer.from(worker));
}

async function openRelayStack(
  scratch: Parameters<typeof openWork>[0],
  origin: string,
  relay: ReturnType<typeof loadRelay>,
  serviceWorker = true,
) {
  const hub = await openWork(scratch, {
    relay,
    dashboardOrigin: origin,
    serviceWorker,
  });
  await keepIssue(hub, ISSUE, scratch.clock.now(), {
    title: "Fix the widget",
    issueLabels: ["bug"],
    assignee: "person-1",
    workflowState: "in-progress",
  });
  assert(hub.listeners.auth);
  const assets = await openFrontSocket(
    join(scratch.directory, "assets.sock"),
    hub.listeners.auth.origin,
    origin,
  );
  const feed = await openFrontSocket(
    join(scratch.directory, "feed.sock"),
    hub.listeners.feed.origin,
    origin,
  );
  return {
    assets,
    feed,
    stopHub: () => hub[Symbol.asyncDispose](),
    close() {
      assets.close();
      feed.close();
    },
  };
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
    const proxy = await openServeProxy(
      () => assetsSocket,
      () => feedSocket,
      () => mayUpdateWorker,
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
      const savedBy = Date.now() + 15_000;
      while (Date.now() < savedBy && !(await page.evaluate(storedViewExists))) {
        await Bun.sleep(50);
      }
      expect(await page.evaluate(storedViewExists)).toBe(true);
      await page.goto(`${proxy.origin}/#work`);
      await page.getByText("Fix the widget", { exact: true }).waitFor();
      await page.goto("about:blank");
      await page.setViewportSize({ width: 390, height: 844 });
      await context.setOffline(true);
      const connectionWakes = Bun.sleep(4_000);
      const saved = await page.goto(`${proxy.origin}/`, {
        waitUntil: "domcontentloaded",
      });
      expect(saved?.status()).toBe(200);
      await page
        .getByText("Fix the widget", { exact: true })
        .waitFor({ timeout: 5_000 });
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
      await replace(
        upgrade,
        changedRelay(relay, 'document.body.dataset.relayVersion = "updated";'),
      );
      await page.goto(`${proxy.origin}/`, { waitUntil: "domcontentloaded" });
      await page.waitForFunction(
        () => document.body.getAttribute("data-relay-version") === "updated",
        undefined,
        { timeout: 10_000 },
      );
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
  60_000,
);
