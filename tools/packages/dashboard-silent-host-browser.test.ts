// Scope: Fleet Health for an administrator while a host is silent, at desktop
// and phone widths: the sign on Health, since when the host is silent, and the
// result waiting for approval that only it can publish.
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { buildPackage } from "./build-package.ts";
import { openHealth } from "./dashboard-browser-fixture.ts";
import {
  enrollmentScratch,
  openHub,
  ORIGIN,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import { frame, terms } from "./hub-viewer-requests.ts";
import { claimedWork, repositories } from "./hub-work-result-fixture.ts";
import { PATCH } from "./hub-effects-fixture.ts";

const ROOT = join(import.meta.dirname, "../..");

test("Health names a silent host, since when, and the result it holds", async () => {
  using scratch = enrollmentScratch();
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(ROOT, "packages/app", dir);
  await using hub = await openHub(scratch, "hub", {
    repositories,
    relay: loadRelay(dir, digest),
    dashboardOrigin: ORIGIN,
  });
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read", "fleet.read"],
    fleetScope: "all",
  });
  const host = await claimedWork(hub, scratch);
  await host.report({
    idempotencyKey: "proposal",
    resultKind: "proposal",
    outcome: "proposed",
    patchDigest: PATCH,
    approvalId: "0123456789abcdef01234567",
  });
  const said = await signedBy(
    host.signer(),
    hub.pin,
    scratch.clock,
    "/v1/status",
    frame("host.status", {
      hostSampleSeq: 1,
      sampledAtMs: scratch.clock.now(),
      totalSlots: 4,
      availableSlots: 3,
      activeAttempts: 1,
      degraded: false,
    }),
  )();
  expect(said.status).toBe(200);
  // Past the Hub's wait for a call, and within the attempt's lease.
  scratch.advance(200_000);
  await using health = await openHealth(hub);
  const { page } = health;
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const silence = page.locator(".host-card", {
      hasText: "No report since",
    });
    try {
      await silence.waitFor({ timeout: 25_000 });
    } catch {
      throw new Error(
        `Fleet Health at ${width} px: ${await page.locator("body").textContent()}`,
      );
    }
    expect(await silence.textContent()).toContain(
      "can't be published until the machine is back",
    );
    const sign = page
      .getByRole("navigation", { name: "Jig" })
      .locator(".count.health");
    expect(await sign.textContent()).toContain("A machine is silent");
    expect(
      await silence.evaluate((node) => node.scrollWidth <= node.clientWidth),
    ).toBe(true);
    const output = process.env.JIG_SILENT_HOST_SCREENSHOTS;
    if (output) {
      mkdirSync(output, { recursive: true });
      await silence.evaluate((node) => node.scrollIntoView({ block: "start" }));
      await page.screenshot({
        path: join(output, width === 390 ? "phone.png" : "desktop.png"),
        timeout: 25_000,
      });
    }
  }
  // Full packages/app build plus headless Chromium launch across two viewports.
}, 90_000);
