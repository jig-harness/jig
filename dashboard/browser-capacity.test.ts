import { expect } from "bun:test";
import type { Page } from "playwright-core";
import { open, settled, shortControls, shows, until } from "./browser-page.ts";
import {
  browserSuite,
  LAPTOP,
  openView,
  PHONE,
  TIMEOUT,
} from "./browser-suite.ts";
import { capacityReport } from "./fixture-capacity.ts";

const { browserIt, requireBrowser, served } = await browserSuite();

function account(page: Page, name: string) {
  return page.getByRole("article", { name, exact: true });
}

function dispatchCost(page: Page) {
  return page
    .getByRole("region", { name: "Top-level dispatch" })
    .locator(".capacityTotals div", { hasText: /^Cost/ })
    .locator("dd");
}

for (const viewport of [{ width: 320, height: 740 }, PHONE, LAPTOP]) {
  browserIt(
    `shows account capacity and consumption at ${viewport.width}px`,
    async () => {
      const server = await served("capacity");
      const { page, context, problems, otherOrigins } = await open(
        requireBrowser(),
        server.origin,
        `${server.url}&view=capacity`,
        viewport,
        viewport.width === 390 ? "dark" : "light",
      );
      try {
        await shows(page, ".capacityAttribution");
        const prime = account(page, "dispatch-prime");
        const configuration = await prime.textContent();
        for (const entry of [
          "gpt-5.4",
          "codex",
          "Subscription",
          "pickup, rearm",
          "strategic, judgment",
          "75 → 75",
          "review",
          "interactive-editor-sessions-from-the-team-terminal",
          "2 + 1 / 6",
          "34% left",
          "12% left",
          "Burning behind pace",
          "Burning ahead of pace",
          "At reserve",
          "Reserve 20% · 0 pts above floor",
        ])
          expect(configuration).toContain(entry);
        const weekly = prime.locator(".capacityGauge", {
          hasText: "Weekly quota",
        });
        expect(
          await prime.locator(".capacityGauge.low").textContent(),
        ).toContain("Short quota");
        expect(await weekly.getAttribute("class")).toContain("critical");
        expect(await weekly.getByRole("meter").getAttribute("value")).toBe(
          "12",
        );
        expect(
          await weekly
            .locator(".capacityFill")
            .evaluate((fill) => (fill as HTMLElement).style.width),
        ).toBe("12%");
        expect(
          await weekly
            .locator(".capacityPaceMark")
            .evaluate((marker) =>
              Number.parseFloat((marker as HTMLElement).style.left),
            ),
        ).toBeCloseTo(50, 1);
        expect(
          await weekly
            .locator(".capacityReserveMark")
            .evaluate((marker) => (marker as HTMLElement).style.left),
        ).toBe("20%");
        expect(
          await prime
            .locator(".capacitySegment.dispatch")
            .evaluate((segment) => getComputedStyle(segment).backgroundImage),
        ).toBe("none");
        expect(
          await prime
            .locator(".capacitySegment.worker")
            .evaluate((segment) => getComputedStyle(segment).backgroundImage),
        ).toContain("repeating-linear-gradient");

        const pool = account(page, "worker-pool");
        const spend = await pool.textContent();
        const provider = pool.locator(".capacityRouting > div").first();
        expect(await provider.locator("dt").textContent()).toBe("Provider");
        expect(await provider.locator("dd").textContent()).toBe("openrouter");
        for (const entry of [
          "1 + 2 / 4",
          "Pay per token",
          "implement, scout",
          "$30.00 / $60.00",
          "$24.00 spent",
          "$6.00 reserved",
          "$3.00 per run",
          "Resets Nov 4 00:00",
          "Clock 70% elapsed · Burning behind pace",
        ])
          expect(spend).toContain(entry);
        expect(await pool.getByRole("progressbar").getAttribute("value")).toBe(
          "50",
        );

        const stale = account(page, "steady-plan");
        expect(await stale.textContent()).toContain("Behind a wall");
        expect(await stale.textContent()).toContain("39% last read");
        expect(await stale.getByRole("meter").count()).toBe(0);
        expect(
          await stale
            .locator(".capacityBar")
            .last()
            .evaluate((bar) => getComputedStyle(bar).borderTopStyle),
        ).toBe("dashed");
        const standby = account(page, "standby");
        expect(await standby.textContent()).toContain("Idle");
        expect(await standby.textContent()).toContain("Quota unmetered");
        expect(await standby.getByRole("meter").count()).toBe(0);
        const blocked = await account(page, "paid-fallback").textContent();
        for (const entry of [
          "1 + ? / 3",
          "Worker leases unreadable",
          "Not admitted",
          "0 → 0",
          "Spend unavailable",
        ])
          expect(blocked).toContain(entry);
        // A weight the machine file never recorded is unknown, so the account
        // is not called out of admission the way a configured zero is.
        const unrecordedWeight = await account(
          page,
          "unrecorded-weight",
        ).textContent();
        expect(unrecordedWeight).toContain("Unknown → 40 effective");
        expect(unrecordedWeight).not.toContain("Not admitted");
        const unrecorded = await account(page, "quiet-reserve").textContent();
        for (const entry of [
          "Wall not recorded",
          "Rate limited",
          "Stale",
          "Reset 16:46",
        ])
          expect(unrecorded).toContain(entry);

        const dispatch = page.getByRole("region", {
          name: "Top-level dispatch",
        });
        expect(await dispatch.textContent()).toContain("At least 150,000");
        expect(await dispatchCost(page).textContent()).toBe("At least $1.20");
        await dispatch
          .getByRole("button", { name: "Models for pickup" })
          .click();
        expect(await dispatch.textContent()).toContain("gpt-5.4");
        expect(await dispatch.textContent()).toContain(
          "No complete usage reading for 1 run.",
        );

        const workers = page.getByRole("region", { name: "Worker briefs" });
        expect(await workers.textContent()).toContain("At least 28,500");
        expect(await workers.textContent()).toContain("At least $0.26");
        await workers
          .getByRole("button", { name: "Worker consumption by role" })
          .click();
        await workers
          .getByRole("button", { name: "Worker consumption by model" })
          .click();
        expect(
          await workers
            .getByRole("listitem")
            .filter({ hasText: "review" })
            .textContent(),
        ).toMatch(/Tokens\s*Unknown\s*Cost\s*Unknown/);
        expect(
          await workers
            .getByRole("listitem")
            .filter({ hasText: "scout" })
            .textContent(),
        ).toMatch(/Tokens\s*0\s*Cost\s*\$0.00/);
        expect(await workers.textContent()).toContain("claude-sonnet-4-6");
        expect(await workers.textContent()).toContain("worker-pool");

        const frame = await page.evaluate(
          () =>
            document.documentElement.scrollWidth -
            document.documentElement.clientWidth,
        );
        expect(frame).toBe(0);
        const columns = await page
          .locator(".capacityAccountGrid")
          .evaluate(
            (grid) =>
              getComputedStyle(grid).gridTemplateColumns.split(" ").length,
          );
        if (viewport.width < 900) {
          expect(columns).toBe(1);
          expect(await shortControls(page)).toEqual([]);
        } else {
          expect(columns).toBeGreaterThan(1);
        }
        expect(otherOrigins).toEqual([]);
        expect(problems).toEqual([]);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );
}

browserIt(
  "opens Capacity from a shared address and reads accounts from an older line",
  async () => {
    const server = await served("quiet");
    const { page, context } = await open(
      requireBrowser(),
      server.origin,
      `${server.url}&view=capacity`,
      LAPTOP,
    );
    try {
      await shows(page, ".pCapacity");
      await shows(page, ".capacityAccount");
      expect(
        await page.locator(".capacityAccount").first().textContent(),
      ).toContain("Worker slots unknown");
      const vendor = page
        .locator(".capacityRouting")
        .first()
        .locator("div")
        .first();
      expect(await vendor.locator("dt").textContent()).toBe("Vendor");
      expect(await vendor.locator("dd").textContent()).toBe("claude");
      await shows(page, ".capacityAttribution");
      expect(await dispatchCost(page).textContent()).toBe("Unknown");
    } finally {
      await context.close();
    }
  },
  TIMEOUT,
);

browserIt(
  "shows a known zero cost when every top-level dispatch run was priced",
  async () => {
    const server = await served("capacity");
    const { page, context } = await open(
      requireBrowser(),
      server.origin,
      `${server.url}&view=capacity`,
      LAPTOP,
    );
    try {
      await shows(page, ".capacityAttribution");
      const report = capacityReport("2026-11-03T16:47:30.000Z");
      await page.route("**/capacity?*", (route) =>
        route.fulfill({
          json: {
            ok: true,
            value: {
              ...report,
              dispatchCost: { costMicros: 0, pricedRuns: 3 },
            },
          },
        }),
      );
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await until(
        "the exact zero cost is shown",
        async () => (await dispatchCost(page).textContent()) === "$0.00",
      );
    } finally {
      await context.close();
    }
  },
  TIMEOUT,
);

browserIt(
  "reads consumption only on Capacity and keeps accounts and the last report after a read failure",
  async () => {
    const server = await served("capacity");
    const { page, context, requests, problems } = await open(
      requireBrowser(),
      server.origin,
      server.url,
      LAPTOP,
      "light",
      [/status of 503/],
    );
    try {
      await settled(page);
      expect(
        requests.some((url) => new URL(url).pathname === "/capacity"),
      ).toBe(false);
      const response = page.waitForResponse(
        (response) => new URL(response.url()).pathname === "/capacity",
      );
      await openView(page, "Capacity");
      const answer = await response;
      expect(answer.request().method()).toBe("GET");
      expect(answer.ok()).toBe(true);
      await shows(page, ".capacityAttribution");

      await page.route("**/capacity?*", (route) =>
        route.fulfill({
          status: 503,
          json: {
            ok: false,
            failure: {
              code: "capacity-unavailable",
              reason: "Telemetry temporarily unavailable.",
            },
          },
        }),
      );
      await page.getByRole("button", { name: "Refresh", exact: true }).click();
      await shows(page, ".capacityReadFailure");
      expect(
        await page.locator(".capacityReadFailure").textContent(),
      ).toContain("Telemetry temporarily unavailable.");
      expect(await account(page, "worker-pool").isVisible()).toBe(true);
      expect(
        await page.getByRole("region", { name: "Worker briefs" }).isVisible(),
      ).toBe(true);
      expect(problems).toEqual([]);
    } finally {
      await context.close();
    }
  },
  TIMEOUT,
);
