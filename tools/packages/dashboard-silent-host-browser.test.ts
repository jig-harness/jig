// Scope: Fleet Health for an administrator while a host is silent, at desktop
// and phone widths: the sign on Health, since when the host is silent, and the
// result waiting for approval that only it can publish.
import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { buildPackage } from "./build-package.ts";
import {
  enrollmentScratch,
  openHub,
  ORIGIN,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import { asAlice, frame, terms } from "./hub-viewer-requests.ts";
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
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    const page = await browser.newPage({
      viewport: { width: 1440, height: 900 },
      serviceWorkers: "block",
    });
    await page.route(`${ORIGIN}/**`, async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const listener = url.pathname.startsWith("/feed/")
        ? hub.listeners.feed
        : hub.listeners.auth;
      const response = await fetch(
        `${listener?.origin}${url.pathname}${url.search}`,
        {
          method: request.method(),
          headers: {
            ...(await request.allHeaders()),
            ...asAlice,
            host: url.host,
          },
          body: request.postData() ?? undefined,
          signal: AbortSignal.timeout(8_000),
        },
      );
      await route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()),
      });
    });
    await page.goto(`${ORIGIN}/#health`, {
      waitUntil: "domcontentloaded",
      timeout: 8_000,
    });
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      const silence = page.locator(".host-card", {
        hasText: "No contact since",
      });
      try {
        await silence.waitFor({ timeout: 8_000 });
      } catch {
        throw new Error(
          `Fleet Health at ${width} px: ${await page.locator("body").innerText()}`,
        );
      }
      expect(await silence.textContent()).toContain(
        "can't be published until the host is back",
      );
      const sign = page
        .getByRole("navigation", { name: "Relay" })
        .locator(".count.health");
      expect(await sign.textContent()).toContain("A host is silent");
      expect(
        await silence.evaluate((node) => node.scrollWidth <= node.clientWidth),
      ).toBe(true);
      const output = process.env.JIG_SILENT_HOST_SCREENSHOTS;
      if (output) {
        mkdirSync(output, { recursive: true });
        await silence.evaluate((node) =>
          node.scrollIntoView({ block: "start" }),
        );
        await page.screenshot({
          path: join(output, width === 390 ? "phone.png" : "desktop.png"),
          timeout: 8_000,
        });
      }
    }
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.close();
  } finally {
    await browser.close();
  }
}, 30_000);
