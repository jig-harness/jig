// Scope: Chromium recovers from a broken Relay build with the server worker kill switch.
import { expect, test } from "bun:test";
import { chromium } from "playwright-core";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import {
  browserLaunchOptions,
  type BrowserNavigator,
} from "./dashboard-pwa-fixture.ts";
import {
  AFTER_RESTART_MS,
  openBrokenRelay,
  openRelayRestartFixture,
} from "./dashboard-pwa-restart-fixture.ts";

declare const caches: { keys(): Promise<string[]> };

test.skipIf(skipsOnWindows("file-system", "front uses a Unix socket"))(
  "Chromium obeys the Relay worker kill switch without a worker-script update",
  async () => {
    await using resources = new AsyncDisposableStack();
    let mayUpdateWorker = true;
    const fixture = await openRelayRestartFixture(resources, {
      mayUpdateWorker: () => mayUpdateWorker,
    });
    const { origin, page, relay } = fixture;
    await openBrokenRelay(fixture);
    // The active worker must be able to recover this page even if the
    // browser's worker-script update has not succeeded.
    mayUpdateWorker = false;

    const firstBrowser = await chromium.launch(browserLaunchOptions());
    resources.defer(() => firstBrowser.close());
    const first = await firstBrowser.newPage();
    await fixture.stopHub();
    const offline = await first.goto(origin, { waitUntil: "domcontentloaded" });
    expect(offline?.status()).toBe(502);
    expect(offline?.headers().refresh).toBe("3");

    // The fresh browser follows the retry header while the existing worker
    // unregisters and clears its cache. Both pages get the same deadline.
    await fixture.restart(relay, false);
    const allWork = { name: "All work", exact: true } as const;
    const timeout = { timeout: AFTER_RESTART_MS };
    await Promise.all([
      first.getByRole("heading", allWork).waitFor(timeout),
      page.getByRole("heading", allWork).waitFor(timeout),
      page.getByText("Live", { exact: true }).waitFor(timeout),
      page.goto(origin, { waitUntil: "domcontentloaded", ...timeout }),
    ]);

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
  },
  90_000,
);
