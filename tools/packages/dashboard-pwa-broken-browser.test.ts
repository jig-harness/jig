// Scope: Chromium observes a broken Relay release served by a restarted Hub.
import { expect, test } from "bun:test";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import {
  openBrokenRelay,
  openRelayRestartFixture,
} from "./dashboard-pwa-restart-fixture.ts";

test.skipIf(skipsOnWindows("file-system", "front uses a Unix socket"))(
  "Chromium reaches the broken Relay build after a Hub restart",
  async () => {
    await using resources = new AsyncDisposableStack();
    const fixture = await openRelayRestartFixture(resources);
    const error = await openBrokenRelay(fixture);
    expect(error.message).toContain("Unexpected token");
    expect(await fixture.page.locator("#relay").textContent()).toBe("");
  },
  90_000,
);
