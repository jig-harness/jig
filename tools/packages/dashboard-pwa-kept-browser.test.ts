// Scope: a Relay page the phone kept in memory takes a release made while it was away.
import { test } from "bun:test";
import type { BrowserWindow } from "happy-dom";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { changedRelay } from "./dashboard-pwa-fixture.ts";
import {
  AFTER_RESTART_MS,
  openRelayRestartFixture,
} from "./dashboard-pwa-restart-fixture.ts";

declare const document: BrowserWindow["document"];
declare const window: BrowserWindow["window"];

test.skipIf(skipsOnWindows("file-system", "front uses a Unix socket"))(
  "Chromium resumes a kept Relay page onto the release from a restarted Hub",
  async () => {
    await using resources = new AsyncDisposableStack();
    const {
      page: kept,
      origin,
      relay,
      restart,
    } = await openRelayRestartFixture(resources);
    // With a query it comes from the Hub, so no opening window helps it.
    await kept.addInitScript(() => {
      const real = Date.now;
      Date.now = () =>
        real() + Number(document.body?.getAttribute("data-away-ms") ?? 0);
    });
    await kept.goto(`${origin}/?kept=1`);
    await kept.getByText("Live", { exact: true }).waitFor({ timeout: 10_000 });
    await restart(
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
      { timeout: AFTER_RESTART_MS },
    );
  },
  90_000,
);
