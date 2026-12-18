/**
 * Real-browser acceptance tests for Relay Inbox and Relay Health views:
 * - Inbox: durable `questionId`, `optionVersion`, `receiver`, authenticated
 *   `actor`, recorded `evidence`; preserved Send permissions, token keep,
 *   and ADR-0023 confirmation (including optionVersion drift invalidation);
 *   strict separation of browser send submission vs station receipt/outcome;
 *   direct Work ↔ Inbox and real forge/tracker links; phone/desktop layout.
 * - Health: deduplicated merges, pooled cycle-time median (never median of
 *   medians), stalled work, occupancy hours, 7d/14d range switching, host
 *   display filtering, stale-host capacity exclusion + partial coverage, and
 *   owner-scoped visibility (`fleetResourcesVisible`).
 */
import { describe, expect } from "bun:test";
import type { Page } from "playwright-core";
import type {
  LineSnapshot,
  StateAnswer,
} from "../../plugin/dispatch/lib/dashboard-contract.ts";
import { shortControls, shows, until } from "./browser-page.ts";
import {
  browserSuite,
  DESKTOP_WIDE,
  LAPTOP,
  PHONE,
  SMALL_PHONE,
  TIMEOUT,
} from "./browser-suite.ts";
import {
  INBOX_AUTH_QUESTION_ID,
  INBOX_OPTION_VERSION_V1,
  INBOX_OPTION_VERSION_V2,
  INBOX_QUESTION_ID,
  relayInboxHealthLine,
} from "../fixture-relay-inbox-health.ts";

const { browserIt, requireBrowser, served } = await browserSuite();

async function openRelayPage(options: {
  view: "needs" | "work" | "merge" | "capacity";
  viewport?: { width: number; height: number };
  theme?: "light" | "dark";
  line?: LineSnapshot;
  disableTemporal?: boolean;
}) {
  const server = await served("merge");
  const context = await requireBrowser().newContext({
    viewport: options.viewport ?? LAPTOP,
    colorScheme: options.theme ?? "light",
  });
  const page = await context.newPage();
  if (options.disableTemporal) {
    await page.addInitScript(() => {
      Object.defineProperty(globalThis, "Temporal", {
        configurable: true,
        value: undefined,
      });
    });
  }
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));

  let currentLine = options.line ?? relayInboxHealthLine();
  await page.route("**/state?*", async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { ok: true; value: StateAnswer };
    await route.fulfill({
      response,
      json: { ...body, value: { ...body.value, line: currentLine } },
    });
  });

  const themeParam = options.theme ? `&theme=${options.theme}` : "";
  await page.goto(`${server.url}&view=${options.view}${themeParam}`);
  return {
    page,
    context,
    problems,
    async refresh(nextLine: LineSnapshot) {
      currentLine = nextLine;
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    },
  };
}

async function horizontalOverflow(page: Page): Promise<number> {
  return await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
}

describe("Relay Inbox view", () => {
  browserIt(
    "renders durable bindings, recorded evidence, Work <-> Inbox deep links, and keeps submission distinct from station receipt",
    async () => {
      const session = await openRelayPage({ view: "needs" });
      const { page, context, problems } = session;
      const posted: Array<{ url: string; body: string }> = [];

      await page.route("https://api.github.com/user", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          json: { login: "maintainer-a" },
        });
      });
      await page.route(
        "https://api.github.com/repos/**/issues/**/comments",
        async (route) => {
          const payload = route.request().postDataJSON() as { body: string };
          posted.push({ url: route.request().url(), body: payload.body });
          await route.fulfill({
            status: 201,
            contentType: "application/json",
            json: {
              html_url:
                "https://github.com/example-org/web/pull/501#issuecomment-701",
            },
          });
        },
      );

      try {
        await shows(page, ".pNeeds");

        // 1. Durable bindings & recorded evidence render cleanly on the decision row.
        const meta = page.locator(`[data-question-id="${INBOX_QUESTION_ID}"]`);
        await meta.waitFor({ state: "visible" });
        expect(await meta.getAttribute("data-option-version")).toBe(
          INBOX_OPTION_VERSION_V1,
        );
        expect(await meta.getAttribute("data-receiver")).toBe(
          "drive@example-org/web#501",
        );
        const metaText = await meta.textContent();
        expect(metaText).toContain(INBOX_QUESTION_ID);
        expect(metaText).toContain(INBOX_OPTION_VERSION_V1);
        expect(metaText).toContain("drive@example-org/web#501 (Cedar)");
        expect(metaText).toContain("viewer alice@example.com");

        // Recorded evidence opens on demand.
        const evidence = meta.locator(".inboxEvidence");
        await evidence.locator("summary").click();
        expect(await evidence.textContent()).toContain(
          "Checks passed on head commit 3fa9c2d1",
        );

        // Before sending, submission and station receipt are separate initial states.
        expect(
          await meta
            .locator("[data-inbox-submission-state]")
            .getAttribute("data-inbox-submission-state"),
        ).toBe("not-sent");
        expect(
          await meta
            .locator("[data-inbox-receipt-state]")
            .getAttribute("data-inbox-receipt-state"),
        ).toBe("awaiting-receipt");

        // 2. Direct link from Inbox to related Work item and back via #inbox/<questionId>.
        const primaryCard = page.locator(".need").filter({ has: meta }).first();
        await primaryCard.locator(".inboxWorkLink").click();
        await shows(page, ".relayWorkDetail");
        const workDetail = page.getByRole("complementary", {
          name: "Work details",
        });
        await workDetail.getByRole("link", { name: /View decisions/ }).click();
        await shows(page, ".pNeeds");
        await until(
          "Inbox highlights deep-linked card",
          async () =>
            (await page.locator('[data-inbox-selected="true"]').count()) === 1,
        );
        expect(
          await page.locator('[data-inbox-selected="true"]').textContent(),
        ).toContain(INBOX_QUESTION_ID);

        // 3. Keep a Send token (existing permission & local-unlock boundary).
        await page.getByRole("button", { name: /Send from here/ }).click();
        const settings = page.locator(".sendSettings");
        await settings.waitFor({ state: "visible" });
        await settings
          .locator('input[type="password"]')
          .fill("github_pat_example_token_12345");
        await settings.getByRole("button", { name: /Test and keep/ }).click();
        await until(
          "token is kept for maintainer-a",
          async () =>
            (await settings.textContent())?.includes("maintainer-a") === true,
        );

        // 4. Pick an option and arm confirmation; verify GuardBindings shows durable bindings.
        const firstCard = page
          .locator(".need")
          .filter({
            has: page.locator(`[data-question-id="${INBOX_QUESTION_ID}"]`),
          })
          .first();
        await firstCard.locator("button.opt").first().click();
        await firstCard.locator("button.copy.send").first().click();

        const guard = firstCard.locator(".guard");
        await guard.waitFor({ state: "visible" });
        const guardText = await guard
          .locator("[data-guard-bindings]")
          .textContent();
        expect(guardText).toContain(INBOX_QUESTION_ID);
        expect(guardText).toContain(INBOX_OPTION_VERSION_V1);
        expect(guardText).toContain("drive@example-org/web#501");
        expect(guardText).toContain("forge @maintainer-a");

        // 5. OptionVersion drift disarms confirmation and drops stale pick automatically.
        await session.refresh(
          relayInboxHealthLine({ optionVersion: INBOX_OPTION_VERSION_V2 }),
        );
        await until(
          "optionVersion drift updates row and disarms guard",
          async () =>
            (await firstCard
              .locator(`[data-option-version="${INBOX_OPTION_VERSION_V2}"]`)
              .count()) === 1 && (await guard.count()) === 0,
        );

        // 6. Re-pick on the current optionVersion, confirm Send, and verify distinct submission vs receipt events.
        await firstCard.locator("button.opt").first().click();
        await firstCard.locator("button.copy.send").first().click();
        await guard.waitFor({ state: "visible" });
        await guard.locator("button.copy.send").click();

        await until("GitHub comment posted", async () => posted.length === 1);
        const liveMeta = firstCard.locator(
          `[data-question-id="${INBOX_QUESTION_ID}"]`,
        );
        await until(
          "submission marked submitted while station receipt remains awaiting-receipt",
          async () =>
            (await liveMeta
              .locator('[data-inbox-submission-state="submitted"]')
              .count()) === 1,
        );
        // Posted answer is NEVER conflated with station receipt/action!
        expect(
          await liveMeta
            .locator("[data-inbox-receipt-state]")
            .getAttribute("data-inbox-receipt-state"),
        ).toBe("awaiting-receipt");
        expect(
          await liveMeta.locator("[data-inbox-receipt-state]").textContent(),
        ).toContain("Awaiting station receipt");

        // 7. Once the station reports receipt/outcome in a subsequent snapshot, receipt updates separately.
        await session.refresh(
          relayInboxHealthLine({
            optionVersion: INBOX_OPTION_VERSION_V2,
            actedQuestionId: INBOX_QUESTION_ID,
          }),
        );
        await until(
          "station receipt transitions to acted",
          async () =>
            (await liveMeta
              .locator('[data-inbox-receipt-state="acted"]')
              .count()) === 1,
        );
        expect(
          await liveMeta.locator("[data-inbox-receipt-state]").textContent(),
        ).toContain("Drive resumed with the chosen option.");

        expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
        expect(problems).toEqual([]);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  for (const [label, viewport] of [
    ["390px phone", PHONE],
    ["320px phone", SMALL_PHONE],
  ] as const) {
    browserIt(
      `keeps Inbox touch targets >= 44px with zero horizontal overflow at ${label}`,
      async () => {
        const { page, context, problems } = await openRelayPage({
          view: "needs",
          viewport,
          theme: viewport.width === 320 ? "dark" : "light",
        });
        try {
          await shows(page, ".pNeeds");
          await page
            .locator(`[data-question-id="${INBOX_AUTH_QUESTION_ID}"]`)
            .waitFor({ state: "visible" });
          expect(await shortControls(page)).toEqual([]);
          expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
          expect(problems).toEqual([]);
        } finally {
          await context.close();
        }
      },
      TIMEOUT,
    );
  }
});

describe("Relay Health view", () => {
  browserIt(
    "shows deduplicated outcomes, pooled cycle median, stale-host exclusion, 7d/14d ranges, and host display filtering without Temporal",
    async () => {
      const { page, context, problems } = await openRelayPage({
        view: "capacity",
        viewport: LAPTOP,
        disableTemporal: true,
      });
      try {
        await shows(page, ".relayHealth");
        expect(await page.evaluate(() => typeof globalThis.Temporal)).toBe(
          "undefined",
        );

        // Partial coverage banner names fresh hosts and excludes stale Pine.
        const coverage = page.locator("[data-health-coverage]");
        expect(await coverage.getAttribute("data-health-coverage")).toBe(
          "partial",
        );
        expect(await coverage.textContent()).toContain("Partial coverage");
        expect(await coverage.textContent()).toContain("Cedar");
        expect(await coverage.textContent()).toContain("Elm");
        expect(await coverage.textContent()).toContain("Pine");

        // Combined slot capacity excludes stale Pine (4/6 + 2/4 = 6/10).
        expect(
          await page.locator("[data-health-capacity-label]").textContent(),
        ).toContain("6 / 10 slots");
        expect(
          await page.locator("[data-health-excluded-stale]").textContent(),
        ).toContain("Pine");
        expect(await page.locator(".healthSlotPip").count()).toBe(10);
        expect(await page.locator(".healthSlotPip.used").count()).toBe(6);

        // 14d outcomes: deduplicated merges, pooled raw median (1h 21m), stalled, occupancy.
        expect(
          await page.locator("[data-health-merges-total]").textContent(),
        ).toBe("42");
        expect(
          await page.locator("[data-health-cycle-value]").textContent(),
        ).toBe("1h 21m");
        expect(
          await page.locator("[data-health-stalled-total]").textContent(),
        ).toBe("5");
        expect(
          await page.locator("[data-health-occupancy-total]").textContent(),
        ).toBe("94.5h");
        expect(await page.locator(".healthDayBtn").count()).toBe(14);

        // Switch to 7d range: never computes a median-of-medians.
        await page.locator('[data-health-range="7"]').click();
        expect(await page.locator(".healthDayBtn").count()).toBe(7);
        expect(
          await page.locator("[data-health-merges-total]").textContent(),
        ).toBe("28");
        expect(
          await page.locator("[data-health-cycle-value]").textContent(),
        ).toBe("By day");
        expect(
          await page.locator("[data-health-cycle-note]").textContent(),
        ).toContain("1h 21m");

        // Selecting a day bar updates live readout with that day's pooled median.
        const firstDay = page.locator(".healthDayBtn").first();
        const dayKey = await firstDay.getAttribute("data-health-day");
        await firstDay.click();
        expect(
          await page.locator("[data-health-day-readout]").textContent(),
        ).toContain(dayKey ?? "");

        // Host display filter synced via Dispatch reports host row: select stale Pine.
        await page.locator('[data-health-host="host-pine"]').click();
        expect(await coverage.getAttribute("data-health-coverage")).toBe(
          "stale",
        );
        expect(
          await page.locator("[data-health-capacity-label]").textContent(),
        ).toContain("Withheld (stale report)");
        expect(
          await page.locator("[data-health-scope-note]").textContent(),
        ).toContain("Pine");
        expect(await page.locator(".healthSlotPip").count()).toBe(0);

        // Reset to all hosts, then pick fresh Cedar via top-bar select.
        await page.getByRole("button", { name: "Show all hosts" }).click();
        expect(await coverage.getAttribute("data-health-coverage")).toBe(
          "partial",
        );
        await page.locator("[data-host-filter]").selectOption("host-cedar");
        expect(await coverage.getAttribute("data-health-coverage")).toBe(
          "current",
        );
        expect(
          await page.locator("[data-health-capacity-label]").textContent(),
        ).toContain("4 / 6 slots");

        expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
        expect(problems).toEqual([]);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  browserIt(
    "withholds machine capacity, host load, accounts, and change-feed internals when fleetResourcesVisible is false",
    async () => {
      const { page, context, problems } = await openRelayPage({
        view: "capacity",
        viewport: LAPTOP,
        line: relayInboxHealthLine({ fleetResourcesVisible: false }),
      });
      try {
        await shows(page, ".relayHealth");
        expect(
          await page
            .locator(".relayHealth")
            .getAttribute("data-fleet-resources-visible"),
        ).toBe("false");
        expect(await page.locator("[data-health-fleet-hidden]").count()).toBe(
          1,
        );
        expect(
          await page.locator("[data-health-capacity-summary]").count(),
        ).toBe(0);
        expect(await page.locator(".healthSlotPip").count()).toBe(0);
        expect(await page.locator(".capacityAccount").count()).toBe(0);
        expect(
          await page
            .locator(".pCapacity")
            .getAttribute("data-fleet-visibility"),
        ).toBe("restricted");

        const bodyText = (await page.locator("main").textContent()) ?? "";
        expect(bodyText).not.toContain("4 / 6 slots");
        expect(bodyText).not.toContain("Change feed:");
        // Scoped repository outcomes still appear.
        expect(bodyText).toContain("Merged PRs");
        expect(bodyText).toContain("42");

        expect(problems).toEqual([]);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  for (const [label, viewport] of [
    ["1920px desktop", DESKTOP_WIDE],
    ["390px phone", PHONE],
    ["320px phone", SMALL_PHONE],
  ] as const) {
    browserIt(
      `renders Health cleanly with zero overflow at ${label}`,
      async () => {
        const { page, context, problems } = await openRelayPage({
          view: "capacity",
          viewport,
          theme: viewport.width === 390 ? "dark" : "light",
        });
        try {
          await shows(page, ".relayHealth");
          if (viewport.width < 900) {
            expect(await shortControls(page)).toEqual([]);
          }
          expect(await horizontalOverflow(page)).toBeLessThanOrEqual(0);
          expect(problems).toEqual([]);
        } finally {
          await context.close();
        }
      },
      TIMEOUT,
    );
  }
});
