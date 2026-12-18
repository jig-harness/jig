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
import { capacityReport } from "../fixture-capacity.ts";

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

/** How far the page scrolls sideways: nothing, at every width it serves. */
function horizontalOverflow(page: Page): Promise<number> {
  return page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
}

/** The left edge of each of a card's matrix cells, so two cards' columns can be compared. */
function cellLefts(page: Page): Promise<number[][]> {
  return page
    .locator(".capacityAccount")
    .evaluateAll((rows) =>
      rows
        .slice(0, 2)
        .map((row) =>
          [
            ".capacityIdentity",
            ".capacitySlotsCell",
            ".capacityQuotaCell",
            ".capacityRoutingCell",
          ].map((selector) =>
            Math.round(
              (
                row.querySelector(selector) as HTMLElement
              ).getBoundingClientRect().left,
            ),
          ),
        ),
    );
}

/** The system's text colour, which forced colours draw the page in. */
function systemTextColor(page: Page): Promise<string> {
  return page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "CanvasText";
    document.body.append(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
}

function styleOf(page: Page, selector: string, property: string) {
  return page
    .locator(selector)
    .first()
    .evaluate(
      (element, name) => getComputedStyle(element).getPropertyValue(name),
      property,
    );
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
          "75 → 75 effective",
          "review",
          "interactive-editor-sessions-from-the-team-terminal",
          "2 + 1 / 6 · 50%",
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
        for (const entry of [
          "1 + 2 / 4 · 75%",
          "Pay per token",
          "implement, scout",
          "$30.00 / $60.00",
          "$24.00 spent",
          "$6.00 reserved",
          "$3.00 per run",
          "openrouter",
          "Resets Nov 4 00:00",
          "Clock 70% elapsed · Burning behind pace",
        ])
          expect(spend).toContain(entry);
        expect(await pool.getByRole("progressbar").getAttribute("value")).toBe(
          "50",
        );

        const stale = account(page, "steady-plan");
        expect(await stale.textContent()).toContain("walled");
        expect(await stale.textContent()).toContain("Lifts 18:30");
        expect(await stale.textContent()).toContain("39% last read");
        expect(await stale.getByRole("meter").count()).toBe(0);
        expect(
          await stale
            .locator(".capacityBar")
            .last()
            .evaluate((bar) => getComputedStyle(bar).borderTopStyle),
        ).toBe("dashed");
        // A flat-rate plan without a current window says so in words, which
        // no colour carries alone.
        const standby = account(page, "standby");
        expect(await standby.textContent()).toContain("Idle");
        expect(await standby.textContent()).toContain("Quota unmetered");
        expect(await standby.getByRole("meter").count()).toBe(0);
        const blocked = await account(page, "paid-fallback").textContent();
        for (const entry of [
          "1 + ? / 3",
          "Worker leases unreadable",
          "not admitted",
          "The routing weight is zero.",
          "0 → 0",
          "Spend unavailable",
        ])
          expect(blocked).toContain(entry);
        // A weight recorded as unreadable closes admission (`accounts.ts`), so
        // the card names it where a configured zero is named too, while the
        // weight's own detail still reads its effective figure.
        const unrecordedWeight = await account(
          page,
          "unrecorded-weight",
        ).textContent();
        expect(unrecordedWeight).toContain("Unknown → 40 effective");
        expect(unrecordedWeight).toContain("not admitted");
        expect(unrecordedWeight).toContain("weight not recorded");
        const unrecorded = await account(page, "quiet-reserve").textContent();
        for (const entry of [
          "wall not recorded",
          "Rate limited",
          "Stale",
          "Reset 16:46",
        ])
          expect(unrecorded).toContain(entry);

        // The slots legend stands once, in the Accounts header, and no card
        // repeats it.
        expect(
          await page.locator(".capacityAccounts .capacityLegend").count(),
        ).toBe(1);
        expect(
          await page.locator(".capacityAccount .capacityLegend").count(),
        ).toBe(0);
        expect(
          await page.locator(".capacityAccounts .capacitySlotKey").count(),
        ).toBe(2);

        // The routing pills replace the seven-row `<dl>`, and the metadata
        // behind them stays in the fold's own text.
        expect(await page.locator("dl.capacityRouting").count()).toBe(0);
        expect(await page.locator(".capacityPills").count()).toBe(7);
        const routing = prime.locator(".capacityRouting");
        const pills = await routing.locator(".capacityPills").textContent();
        for (const entry of [
          "stages:",
          "excluded:",
          "followup, steward",
          "tiers:",
          "worker:",
          "weight 75",
        ])
          expect(pills).toContain(entry);
        for (const entry of [
          "codex",
          "interactive-editor-sessions-from-the-team-terminal",
        ])
          expect(await routing.textContent()).toContain(entry);
        expect(
          await routing
            .locator(".ghead")
            .evaluate((head) => head.getBoundingClientRect().height),
        ).toBeGreaterThanOrEqual(44);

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

        expect(await horizontalOverflow(page)).toBe(0);
        // The named lines the matrix names are not tracks: only a track is
        // one column.
        const columns = await page.locator(".capacityAccountGrid").evaluate(
          (grid) =>
            getComputedStyle(grid)
              .gridTemplateColumns.replace(/\[[^\]]*\]/g, "")
              .trim()
              .split(/\s+/).length,
        );
        if (viewport.width < 1024) {
          expect(columns).toBe(1);
          expect(await shortControls(page)).toEqual([]);
          expect(
            await page.locator(".capacityColumnHead").first().isVisible(),
          ).toBe(false);
        } else {
          // The matrix's five columns: account, slots, quota, spend, routing.
          expect(columns).toBe(5);
          const [first, second] = await cellLefts(page);
          expect(first).toEqual(second);
          expect(
            await page.locator(".capacityColumnHead").first().isVisible(),
          ).toBe(true);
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
  "wraps the account chips on a phone, each a full touch target",
  async () => {
    const server = await served("capacity");
    for (const viewport of [{ width: 320, height: 568 }, PHONE]) {
      const { page, context } = await open(
        requireBrowser(),
        server.origin,
        `${server.url}&view=capacity`,
        viewport,
      );
      try {
        await shows(page, ".capacityGlance");
        const chips = page.locator(".capacityGlance a");
        expect(await chips.count()).toBe(7);
        const boxes = await chips.evaluateAll((links) =>
          links.map((link) => {
            const box = link.getBoundingClientRect();
            return {
              width: Math.round(box.width),
              height: Math.round(box.height),
              href: link.getAttribute("href"),
              name: link.textContent,
            };
          }),
        );
        for (const [at, box] of boxes.entries()) {
          expect(box.width).toBeGreaterThanOrEqual(44);
          expect(box.height).toBeGreaterThanOrEqual(44);
          expect(box.href).toBe(`#capacity-account-${at}`);
          expect(await page.locator(`#capacity-account-${at}`).count()).toBe(1);
        }
        // Every chip names its account and what it shows, so no chip depends
        // on its colour. Look a chip up by its account, so the checks do not
        // break when the fixture gains one.
        const chipOf = (name: string): string =>
          boxes.find((box) => box.name?.startsWith(name))?.name ?? "";
        expect(chipOf("dispatch-prime")).toContain("2 + 1 / 6");
        expect(chipOf("dispatch-prime")).toContain("12% left");
        expect(chipOf("steady-plan")).toContain("walled");
        expect(chipOf("standby")).toContain("quota unmetered");
        expect(chipOf("unrecorded-weight")).toContain("not admitted");
        expect(chipOf("paid-fallback")).toContain("not admitted");
        expect(chipOf("quiet-reserve")).toContain("wall not recorded");
        expect(await horizontalOverflow(page)).toBe(0);
      } finally {
        await context.close();
      }
    }
  },
  TIMEOUT,
);

browserIt(
  "draws the overview, its sparkline and each stage's split",
  async () => {
    const server = await served("capacity");
    const { page, context } = await open(
      requireBrowser(),
      server.origin,
      `${server.url}&view=capacity`,
      LAPTOP,
    );
    try {
      await shows(page, ".capacityOverview");
      const tiles = await page.locator(".capacityTiles").textContent();
      // The fleet holds four dispatcher slots and a worker slot the leases
      // left unread, of twenty-five.
      for (const entry of [
        "Fleet slots",
        "4 + ? / 25",
        "Worker briefs",
        "3 briefs",
        "Frontier share",
        "100% frontier of read tokens",
        "1 of 7 accounts flat-rate",
      ])
        expect(tiles).toContain(entry);
      const spark = page.locator(".capacitySpark");
      expect(await spark.getByRole("img").getAttribute("viewBox")).toBe(
        "0 0 100 100",
      );
      expect(
        await spark.getByRole("img").getAttribute("preserveAspectRatio"),
      ).toBe("none");
      expect(await spark.getByRole("img").getAttribute("aria-label")).toContain(
        "peak 4 launches at once",
      );
      expect(await spark.textContent()).toContain("peak 4 launches at once");
      expect(
        await spark.locator("polyline").getAttribute("vector-effect"),
      ).toBe("non-scaling-stroke");
      expect(await styleOf(page, ".capacitySparkLine", "width")).toBe(
        await styleOf(page, ".capacitySpark", "width"),
      );
      const stage = await page.locator(".capacityStage").first().textContent();
      for (const entry of [
        "pickup",
        "100% frontier of read tokens",
        "0% other models",
        "150,000 tokens",
      ])
        expect(stage).toContain(entry);
      // The capacity scenario queues nothing, so no stage waits on any account.
      expect(await page.locator(".capacityBottleneck").count()).toBe(0);
    } finally {
      await context.close();
    }
  },
  TIMEOUT,
);

browserIt(
  "calls out queued work no eligible account can start",
  async () => {
    const server = await served("capacity-bottleneck");
    const { page, context } = await open(
      requireBrowser(),
      server.origin,
      `${server.url}&view=capacity`,
      LAPTOP,
    );
    try {
      await shows(page, ".capacityBottleneck");
      const callout = await page.locator(".capacityBottleneck").textContent();
      for (const entry of [
        "Bottleneck",
        "followup",
        "1 queued target",
        "example-org/api",
      ])
        expect(callout).toContain(entry);
      expect(
        await page.locator(".capacityBottleneck").first().isVisible(),
      ).toBe(true);
    } finally {
      await context.close();
    }
  },
  TIMEOUT,
);

browserIt(
  "draws the chips, the sparkline and the bottleneck in the system's colours",
  async () => {
    const server = await served("capacity-bottleneck");
    const { page, context } = await open(
      requireBrowser(),
      server.origin,
      `${server.url}&view=capacity`,
      LAPTOP,
    );
    try {
      await shows(page, ".capacityBottleneck");
      await page.emulateMedia({ forcedColors: "active" });
      expect(
        await page.evaluate(
          () => matchMedia("(forced-colors: active)").matches,
        ),
      ).toBe(true);
      const system = await systemTextColor(page);
      expect(await styleOf(page, ".capacityChip", "border-top-color")).toBe(
        system,
      );
      expect(await styleOf(page, ".capacitySparkLine", "color")).toBe(system);
      expect(
        await styleOf(page, ".capacityBottleneck", "border-top-color"),
      ).toBe(system);
      // The state tag keeps its fill off colour alone: forced colours draw it
      // in the system's colours, whatever the theme gives it.
      expect(
        await styleOf(
          page,
          ".capacityBottleneck .capacityState",
          "background-color",
        ),
      ).toBe(system);
    } finally {
      await context.close();
    }
  },
  TIMEOUT,
);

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
      // An older line records no weight and no stages, so the routing pills
      // say what is unknown rather than what is zero.
      const routing = page.locator(".capacityAccount .capacityRouting").first();
      const pills = await routing.locator(".capacityPills").textContent();
      expect(pills).toContain("all stages");
      expect(pills).toContain("weight unknown");
      expect(
        await routing
          .locator(".capacityDetails")
          .first()
          .locator("dt")
          .first()
          .textContent(),
      ).toBe("Vendor");
      expect(
        await routing
          .locator(".capacityDetails")
          .first()
          .locator("dd")
          .first()
          .textContent(),
      ).toBe("claude");
      await shows(page, ".capacityAttribution");
      expect(await dispatchCost(page).textContent()).toBe("Unknown");
      // The scenario carries no capacity report, so the overview says so
      // instead of drawing an empty series.
      expect(await page.locator(".capacityOverview").textContent()).toContain(
        "Hourly concurrency unavailable.",
      );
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
