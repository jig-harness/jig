import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import type { AccountBudget } from "../../packages/protocol/src/contract/entry.ts";
import { buildPackage } from "./build-package.ts";
import {
  enrollmentScratch,
  openHost,
  ORIGIN,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import { asAlice, frame, terms } from "./hub-viewer-requests.ts";
import { ISSUE, openWork, storeWork } from "./hub-work-fixture.ts";

const ROOT = join(import.meta.dirname, "../..");

function budgets(nowMs: number): AccountBudget[] {
  return [
    {
      name: "Team Claude",
      provider: "anthropic",
      shared: true,
      readAtMs: nowMs - 8 * 60_000,
      windows: [
        {
          name: "short",
          usedPercent: 92,
          reservePercent: 10,
          resetsAtMs: nowMs + 65 * 60_000,
        },
        {
          name: "weekly",
          usedPercent: 64,
          reservePercent: 30,
          resetsAtMs: nowMs + 2 * 86_400_000,
        },
      ],
      limitUntilMs: nowMs + 65 * 60_000,
    },
    {
      name: "Codex",
      provider: "openai",
      shared: false,
      readAtMs: nowMs - 60_000,
      windows: [
        {
          name: "short",
          usedPercent: 47,
          reservePercent: null,
          resetsAtMs: nowMs + 3_600_000,
        },
      ],
      limitUntilMs: null,
    },
    {
      name: "Reached",
      provider: "openscale",
      shared: false,
      readAtMs: null,
      windows: [],
      limitUntilMs: nowMs + 65 * 60_000,
    },
    {
      name: "Gateway",
      provider: "openscale",
      shared: false,
      readAtMs: null,
      windows: [],
      limitUntilMs: null,
    },
  ];
}

test("Relay shows account budgets at desktop and phone widths, with keyboard disclosure", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(ROOT, "packages/app", dir);
  await using hub = await openWork(scratch, {
    relay: loadRelay(dir, digest),
    dashboardOrigin: ORIGIN,
  });
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
    fleetScope: "all",
  });
  const host = await openHost(scratch, hub).join();
  const nowMs = scratch.clock.now();
  const untilMs = nowMs + 65 * 60_000;
  storeWork(hub, (db) =>
    db.run(
      "INSERT INTO work_order(p,work_id,target,evidence_rev,evaluation,remaining,eligibility) VALUES ('work',?,?,1,1,1,?)",
      [
        ISSUE,
        ISSUE,
        JSON.stringify({
          waitingForHost: true,
          waiting: { status: "waiting", reasons: [{ code: "capacity-limit" }] },
        }),
      ],
    ),
  );
  const tell = signedBy(
    host,
    hub.pin,
    scratch.clock,
    "/v1/status",
    frame("host.status", {
      hostSampleSeq: 1,
      sampledAtMs: nowMs,
      totalSlots: 4,
      availableSlots: 0,
      activeAttempts: 0,
      degraded: true,
      accountBudgets: budgets(nowMs),
      quotaBlockedUntilMs: untilMs,
    }),
  );
  expect((await tell()).status).toBe(200);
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
      const headers = {
        ...(await request.allHeaders()),
        ...asAlice,
        host: url.host,
      };
      const payload = request.postData();
      const body =
        url.pathname === "/feed/changes" && payload
          ? JSON.stringify({
              ...JSON.parse(payload),
              payload: { ...JSON.parse(payload).payload, waitMs: 1_000 },
            })
          : (payload ?? undefined);
      const response = await fetch(
        `${listener?.origin}${url.pathname}${url.search}`,
        {
          method: request.method(),
          headers,
          body,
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
      const rows = page.locator(".account-budget summary");
      try {
        await rows.first().waitFor({ timeout: 8_000 });
      } catch {
        throw new Error(
          `Fleet Health at ${width} px: ${await page.locator("body").innerText()}`,
        );
      }
      expect(await rows.count()).toBe(4);
      expect(await rows.nth(1).textContent()).toContain("Limit reached");
      expect(
        await page
          .locator(".budget-usage, .budget-timing")
          .evaluateAll((nodes) =>
            nodes.every(
              (node) =>
                node.scrollWidth <= node.clientWidth &&
                node.getBoundingClientRect().height < 24,
            ),
          ),
      ).toBe(true);
      // Its last figure is old, and its limit is not.
      expect(await rows.first().textContent()).toContain("Limit reached");
      expect(await rows.nth(2).textContent()).toContain("53% left");
      expect(await rows.last().textContent()).toContain("Not reported");
      const sign = page
        .getByRole("navigation", { name: "Relay" })
        .locator(".count.health");
      await sign.waitFor({ timeout: 8_000 });
      expect(await sign.textContent()).toContain(
        "Work waits for account capacity",
      );
      expect(
        await rows
          .first()
          .evaluate((node) => node.scrollWidth <= node.clientWidth),
      ).toBe(true);
      await rows.first().focus();
      await page.keyboard.press("Enter");
      expect(
        await page.getByText("10% reserved", { exact: true }).isVisible(),
      ).toBe(true);
      if (process.env.JIG_ACCOUNT_BUDGET_SCREENSHOTS) {
        const output = process.env.JIG_ACCOUNT_BUDGET_SCREENSHOTS;
        mkdirSync(output, { recursive: true });
        if (width === 390)
          await page
            .locator(".budget-list")
            .evaluate((node) => node.scrollIntoView({ block: "start" }));
        await page.screenshot({
          path: join(output, width === 390 ? "phone.png" : "desktop.png"),
          fullPage: width !== 390,
          timeout: 8_000,
        });
      }
      await rows.first().click();
    }
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await page.close();
  } finally {
    await browser.close();
  }
}, 30_000);
