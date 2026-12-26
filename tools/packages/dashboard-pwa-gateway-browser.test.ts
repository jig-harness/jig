// Scope: real Chromium verification that Relay, opened by another gateway
// viewer, waits for that viewer's Hub answer before it shows the Work an
// earlier viewer left in the browser. Its own file, so the installable-shell
// test in dashboard-pwa-browser.test.ts has the single-file time cap to itself.
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { BrowserWindow } from "happy-dom";
import { chromium } from "playwright-core";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { buildPackage } from "./build-package.ts";
import {
  browserLaunchOptions,
  openRelayStack,
  openServeProxy,
} from "./dashboard-pwa-fixture.ts";
import {
  storedViewExists,
  storedWorkChoices,
  untilStored,
} from "./dashboard-pwa-stored.ts";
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

const ROOT = join(import.meta.dirname, "../..");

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
    // Bob's first Hub answer waits until the page has shown it is waiting: a
    // timer could run out first on a slow runner.
    const { promise: bobHeld, resolve: releaseBob } =
      Promise.withResolvers<void>();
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
            ? bobHeld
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
        releaseBob();
        await page.getByText("Live", { exact: true }).waitFor();
        await page.getByText("Bob’s work", { exact: true }).first().waitFor();
        expect(await priorRows.count()).toBe(0);
        expect(await priorShown()).toBeNull();
      } finally {
        stack.close();
        await stack.stopHub();
      }
    } finally {
      releaseBob();
      proxy.close();
    }
  },
  90_000,
);
