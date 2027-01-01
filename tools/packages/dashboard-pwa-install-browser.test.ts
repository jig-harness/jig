// Scope: Chromium keeps serving the installed shell while a new build installs.
import { expect, test } from "bun:test";
import type { BrowserWindow } from "happy-dom";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { changedRelay } from "./dashboard-pwa-fixture.ts";
import {
  AFTER_RESTART_MS,
  openRelayRestartFixture,
} from "./dashboard-pwa-restart-fixture.ts";

declare const document: BrowserWindow["document"];

const SLOW_SHELL_MS = 6_400;

test.skipIf(skipsOnWindows("file-system", "front uses a Unix socket"))(
  "Chromium keeps one complete Relay shell while a new build installs",
  async () => {
    await using resources = new AsyncDisposableStack();
    let delayInstall = false;
    const slowShellFiles = new Set<string>();
    const { origin, page, relay, restart } = await openRelayRestartFixture(
      resources,
      {
        responseDelay(path, headers) {
          if (
            !delayInstall ||
            headers["x-jig-relay-shell"] !== "1" ||
            (path !== "/relay.html" && path !== "/relay.js")
          )
            return 0;
          slowShellFiles.add(path);
          return SLOW_SHELL_MS;
        },
      },
    );

    await page.goto("about:blank");
    delayInstall = true;
    await restart(
      changedRelay(relay, 'document.body.dataset.relayVersion = "updated";'),
    );
    const openedAt = Date.now();
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    expect(
      await page.locator("body").getAttribute("data-relay-version"),
    ).toBeNull();
    await page.waitForFunction(
      () => document.body.getAttribute("data-relay-version") === "updated",
      undefined,
      { timeout: 2 * SLOW_SHELL_MS + AFTER_RESTART_MS },
    );
    expect(Date.now() - openedAt).toBeGreaterThanOrEqual(2 * SLOW_SHELL_MS);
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
  },
  90_000,
);
