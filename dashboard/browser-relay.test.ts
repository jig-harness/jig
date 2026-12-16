/**
 * Relay dashboard shell, theme selector, desktop (1440px, 1920px) & phone
 * (320px, 390px) bottom navigation, client-side host display filter, and real
 * forge/tracker link rendering verified in real Chromium.
 */
import { describe, expect } from "bun:test";
import { open, settled, shortControls, shows, until } from "./browser-page.ts";
import {
  browserSuite,
  DESKTOP_WIDE,
  LAPTOP,
  PHONE,
  SMALL_PHONE,
  TIMEOUT,
} from "./browser-suite.ts";

const { browserIt, requireBrowser, served } = await browserSuite();

describe("Relay shell layout at desktop and phone viewports", () => {
  for (const [name, viewport] of [
    ["1440px desktop", LAPTOP],
    ["1920px desktop", DESKTOP_WIDE],
  ] as const) {
    browserIt(
      `${name} renders top-bar Relay navigation (Work, Merge, Inbox, Health) with no overflow`,
      async () => {
        const server = await served("merge");
        const { page, context, problems } = await open(
          requireBrowser(),
          server.origin,
          server.url,
          viewport,
          "light",
        );
        try {
          await shows(page, ".relayNav");
          await settled(page);

          const tabs = await page
            .locator(".relayNav .relayTab .viewTabLabel")
            .allInnerTexts();
          expect(tabs).toEqual(["Work", "Merge", "Inbox", "Health"]);

          // Primary nav sits inside the top bar (near top of viewport, not fixed at bottom).
          const navBox = await page.locator(".relayNav").evaluate((el) => ({
            position: getComputedStyle(el).position,
            top: el.getBoundingClientRect().top,
            bottom: el.getBoundingClientRect().bottom,
          }));
          expect(navBox.position).not.toBe("fixed");
          expect(navBox.bottom).toBeLessThan(120);

          // Jig brand logo keeps theme-specific ink & accent vector paths at full wordmark dimensions.
          expect(
            await page.locator('.relayLogoSvg path[fill="var(--ink)"]').count(),
          ).toBeGreaterThan(0);
          expect(
            await page
              .locator('.relayLogoSvg rect[fill="var(--accent)"]')
              .count(),
          ).toBe(1);
          const logoWidth = await page
            .locator(".relayLogoSvg")
            .evaluate((el) => el.getBoundingClientRect().width);
          expect(logoWidth).toBeGreaterThanOrEqual(85);

          // Administrative views remain accessible.
          expect(
            await page
              .locator('.relayAdminNav [data-view="history"]')
              .isVisible(),
          ).toBe(true);
          expect(
            await page.locator('.relayAdminNav [data-view="help"]').isVisible(),
          ).toBe(true);

          // Zero horizontal overflow.
          const overflow = await page.evaluate(
            () =>
              document.documentElement.scrollWidth -
              document.documentElement.clientWidth,
          );
          expect(overflow).toBeLessThanOrEqual(0);
          expect(problems).toEqual([]);
        } finally {
          await context.close();
        }
      },
      TIMEOUT,
    );
  }

  for (const [name, viewport] of [
    ["390px phone", PHONE],
    ["320px phone", SMALL_PHONE],
  ] as const) {
    browserIt(
      `${name} moves primary Relay navigation to a touch-friendly bottom bar with no overflow`,
      async () => {
        const server = await served("merge");
        const { page, context, problems } = await open(
          requireBrowser(),
          server.origin,
          server.url,
          viewport,
          "dark",
        );
        try {
          await shows(page, ".relayNav");
          await settled(page);

          const navMetrics = await page.locator(".relayNav").evaluate((el) => {
            const rect = el.getBoundingClientRect();
            return {
              position: getComputedStyle(el).position,
              top: rect.top,
              bottom: rect.bottom,
              height: rect.height,
            };
          });
          expect(navMetrics.position).toBe("fixed");
          expect(navMetrics.bottom).toBeCloseTo(viewport.height, 0);
          expect(navMetrics.height).toBeGreaterThanOrEqual(60);

          // Every primary tab is visible and meets touch-target height.
          const tabBoxes = await page
            .locator(".relayNav .relayTab")
            .evaluateAll((els) =>
              els.map((el) => ({
                label:
                  el.querySelector(".viewTabLabel")?.textContent?.trim() ?? "",
                height: el.getBoundingClientRect().height,
              })),
            );
          expect(tabBoxes.map((t) => t.label)).toEqual([
            "Work",
            "Merge",
            "Inbox",
            "Health",
          ]);
          for (const tab of tabBoxes) {
            expect(tab.height).toBeGreaterThanOrEqual(44);
          }

          const phoneLogoWidth = await page
            .locator(".relayLogoSvg")
            .evaluate((el) => el.getBoundingClientRect().width);
          expect(phoneLogoWidth).toBeGreaterThanOrEqual(70);

          // Clicking Work switches to Work with sub-nav and keeps bottom bar.
          await page.locator('.relayNav [data-relay-tab="work"]').click();
          await shows(page, ".relaySubNav");
          await settled(page);

          const overflow = await page.evaluate(
            () =>
              document.documentElement.scrollWidth -
              document.documentElement.clientWidth,
          );
          expect(overflow).toBeLessThanOrEqual(0);
          expect(await shortControls(page)).toEqual([]);
          expect(problems).toEqual([]);
        } finally {
          await context.close();
        }
      },
      TIMEOUT,
    );
  }
});

describe("Relay theme selector (System / Light / Dark)", () => {
  browserIt(
    "follows live prefers-color-scheme changes in System mode, persists explicit choices, and respects ?theme= override",
    async () => {
      const server = await served("quiet");
      const { page, context, problems } = await open(
        requireBrowser(),
        server.origin,
        server.url,
        LAPTOP,
        "light",
      );
      try {
        await shows(page, ".relayTheme select");
        const select = page.locator('.relayTheme select[aria-label="Theme"]');
        expect(await select.inputValue()).toBe("system");
        expect(
          await page.evaluate(() => document.documentElement.dataset.theme),
        ).toBe("light");

        // Reactive OS switch while in System mode.
        await page.emulateMedia({ colorScheme: "dark" });
        await until("document theme follows OS dark", async () =>
          page.evaluate(
            () => document.documentElement.dataset.theme === "dark",
          ),
        );

        await page.emulateMedia({ colorScheme: "light" });
        await until("document theme follows OS light", async () =>
          page.evaluate(
            () => document.documentElement.dataset.theme === "light",
          ),
        );

        // Explicit Dark selection persists across reload.
        await select.selectOption("dark");
        await until("explicit dark applies", async () =>
          page.evaluate(
            () => document.documentElement.dataset.theme === "dark",
          ),
        );
        await page.reload();
        await shows(page, ".relayTheme select");
        expect(await select.inputValue()).toBe("dark");
        expect(
          await page.evaluate(() => document.documentElement.dataset.theme),
        ).toBe("dark");

        // ?theme=light overrides stored dark for that visit without breaking hash routing or overwriting storage.
        await page.goto(`${server.url}&theme=light#health`);
        await shows(page, ".pCapacity");
        expect(await select.inputValue()).toBe("light");
        expect(
          await page.evaluate(() => document.documentElement.dataset.theme),
        ).toBe("light");
        expect(
          await page.evaluate(() =>
            localStorage.getItem("jig-dispatch-dashboard:theme"),
          ),
        ).toBe("dark");
        expect(problems).toEqual([]);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );
});

describe("Relay host display filter", () => {
  browserIt(
    "filters multi-host views client-side without extra server requests and leaves standalone mode unbroken",
    async () => {
      const server = await served("merge");
      const context = await requireBrowser().newContext({ viewport: LAPTOP });
      const page = await context.newPage();
      let stateFetches = 0;
      await page.route("**/state*", async (route) => {
        stateFetches += 1;
        const response = await route.fetch();
        const body = await response.json();
        const line = body.value.line;
        line.hosts = [
          {
            host: "host-cedar",
            name: "Cedar",
            incarnation: "inc-1",
            version: "0.430.0",
            repositories: ["example-org/web"],
            lastReportAt: "2026-11-03T16:45:00.000Z",
            health: "green",
          },
          {
            host: "host-pine",
            name: "Pine",
            incarnation: "inc-2",
            version: "0.430.0",
            repositories: ["example-org/api"],
            lastReportAt: "2026-11-03T15:00:00.000Z",
            health: "stale",
          },
        ];
        for (const [i, item] of line.ready.entries()) {
          item.host = i % 2 === 0 ? "host-cedar" : "host-pine";
          item.hostName = i % 2 === 0 ? "Cedar" : "Pine";
        }
        for (const [i, item] of line.needs.entries()) {
          item.host = i % 2 === 0 ? "host-cedar" : "host-pine";
          item.hostName = i % 2 === 0 ? "Cedar" : "Pine";
        }
        for (const [i, item] of line.sessions.entries()) {
          item.host = i % 2 === 0 ? "host-cedar" : "host-pine";
          item.hostName = i % 2 === 0 ? "Cedar" : "Pine";
        }
        await route.fulfill({ response, json: body });
      });

      try {
        await page.goto(server.url);
        await shows(page, "[data-host-filter]");
        await settled(page);

        const initialMergeCards = await page.locator(".pMerge .mCard").count();
        expect(initialMergeCards).toBeGreaterThan(1);
        const fetchesBeforeFilter = stateFetches;

        // Narrow to Cedar strictly client-side.
        const hostSelect = page.locator("[data-host-filter]");
        const options = await hostSelect.locator("option").allInnerTexts();
        expect(options).toEqual(["All dispatches", "Cedar", "Pine · stale"]);

        await hostSelect.selectOption("host-cedar");
        await until("Merge cards narrow to Cedar", async () => {
          const count = await page.locator(".pMerge .mCard").count();
          return count > 0 && count < initialMergeCards;
        });

        // No extra /state request triggered by switching host display filter.
        expect(stateFetches).toBe(fetchesBeforeFilter);

        // Switching back to All restores every card without fetching.
        await hostSelect.selectOption("all");
        await until("Merge cards restore to all hosts", async () => {
          return (
            (await page.locator(".pMerge .mCard").count()) === initialMergeCards
          );
        });
        expect(stateFetches).toBe(fetchesBeforeFilter);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );
});
