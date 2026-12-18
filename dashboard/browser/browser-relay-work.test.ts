import { expect } from "bun:test";
import type { StateAnswer } from "../../plugin/dispatch/lib/dashboard-contract.ts";
import {
  browserSuite,
  LAPTOP,
  openView,
  SMALL_PHONE,
  TIMEOUT,
} from "./browser-suite.ts";
import { shortControls, shows, until } from "./browser-page.ts";
import {
  RELAY_BASE,
  RELAY_NEXT_BASE,
  relayWorkLine,
} from "../fixture-relay-work.ts";

const { browserIt, requireBrowser, served } = await browserSuite();

async function openRelay(
  path: "work" | "merge",
  viewport = LAPTOP,
  initial = relayWorkLine(),
  disableTemporal = false,
) {
  const server = await served("merge");
  const context = await requireBrowser().newContext({ viewport });
  const page = await context.newPage();
  if (disableTemporal)
    await page.addInitScript(() => {
      Object.defineProperty(globalThis, "Temporal", {
        configurable: true,
        value: undefined,
      });
    });
  const problems: string[] = [];
  page.on("pageerror", (error) => problems.push(error.message));
  let line = initial;
  await page.route("**/state?*", async (route) => {
    const response = await route.fetch();
    const body: { value: StateAnswer } = await response.json();
    await route.fulfill({
      response,
      json: { ...body, value: { ...body.value, line } },
    });
  });
  await page.goto(`${server.url}&view=${path}`);
  return {
    page,
    context,
    problems,
    refresh(next: typeof line) {
      line = next;
      return page.evaluate(() => window.dispatchEvent(new Event("focus")));
    },
  };
}

browserIt(
  "Merge ranks verified changes and exposes their command without browser Temporal",
  async () => {
    const { page, context } = await openRelay(
      "merge",
      LAPTOP,
      relayWorkLine(),
      true,
    );
    try {
      await shows(page, ".pMerge");
      expect(await page.evaluate(() => typeof globalThis.Temporal)).toBe(
        "undefined",
      );
      expect(
        await page.getByRole("list", { name: "Merge order" }).count(),
      ).toBe(1);
      const detail = page.getByRole("complementary", { name: "Merge details" });
      expect(await detail.textContent()).toContain("Observed");
      expect(await detail.locator(".mCommand").textContent()).toContain(
        "--match-head-commit",
      );
      expect(
        await detail
          .getByRole("button", { name: /Copy the merge command/ })
          .isVisible(),
      ).toBe(true);
    } finally {
      await context.close();
    }
  },
  TIMEOUT,
);

browserIt(
  "Work filters the combined priority list and opens sampled review history",
  async () => {
    const { page, context, problems } = await openRelay("work");
    try {
      const work = page.getByRole("list", { name: "Work queue" });
      await shows(page, ".relayWork");
      const price = "Cache the price list for an hour";
      const lease = "Keep the lease on restart";
      const titles = () => work.locator(".relayWorkTitle").allTextContents();
      expect(await titles()).toContain(price);
      expect(await titles()).toContain(lease);
      const noLink = work
        .getByRole("listitem")
        .filter({ hasText: "Check the build output" });
      expect(await noLink.getByRole("link", { name: "TOOL-16" }).count()).toBe(
        0,
      );
      expect(await noLink.locator(".record-id-plain").textContent()).toBe(
        "TOOL-16",
      );
      expect((await titles()).indexOf(price)).toBeLessThan(
        (await titles()).indexOf(lease),
      );
      await page
        .getByRole("combobox", { name: "Sort order" })
        .selectOption("rounds");
      expect((await titles())[0]).toBe("Pin the mobile build image");
      await page
        .getByRole("combobox", { name: "Sort order" })
        .selectOption("stall");
      expect((await titles())[0]).toBe("Add the audit export");
      await page
        .getByRole("combobox", { name: "Sort order" })
        .evaluate((el) => {
          if (!(el instanceof HTMLSelectElement))
            throw new Error("Missing sort control");
          const unsupported = new Option("Unsupported order", "constructor");
          el.add(unsupported);
          el.value = unsupported.value;
          el.dispatchEvent(new Event("change", { bubbles: true }));
        });
      expect((await titles())[0]).toBe("Add the audit export");
      expect((await titles()).indexOf(price)).toBeLessThan(
        (await titles()).indexOf(lease),
      );
      await page
        .getByRole("combobox", { name: "Repository" })
        .selectOption("example-org/web");
      const search = page.getByRole("searchbox", { name: "Search work" });
      await search.fill("price");
      expect(await titles()).toEqual([price]);
      await page.locator("[data-host-filter]").selectOption("pine");
      expect(await titles()).toEqual([]);
      await page.locator("[data-host-filter]").selectOption("all");
      const match = work.getByRole("listitem");
      expect(
        await match
          .getByRole("link", { name: "PR #461", exact: true })
          .getAttribute("href"),
      ).toBe("https://forge.example/example-org/web/pull/461");
      expect(
        await match
          .getByRole("link", { name: "#9", exact: true })
          .getAttribute("href"),
      ).toBe("https://forge.example/example-org/web/issues/9");
      await work.getByRole("link", { name: price }).click();

      const detail = page.getByRole("complementary", { name: "Work details" });
      await detail.getByRole("slider", { name: "Review round" }).press("Home");
      expect(await detail.textContent()).toContain("6 new comments");
      expect(await detail.textContent()).toContain("4 unresolved threads");
      expect(await detail.textContent()).toContain("Build failed");
      expect(await detail.textContent()).toContain("Merge conflict");
      expect(await detail.textContent()).toContain("c".repeat(40));
      await detail.getByRole("button", { name: "Next round" }).click();
      expect(await detail.textContent()).toContain("? new comments");
      expect(await detail.textContent()).toContain("? unresolved threads");
      expect(await detail.textContent()).toContain("Round 2 was not recorded.");
      expect(await detail.locator(".relayThreadSegment").count()).toBe(0);
      await detail.getByRole("button", { name: "Next round" }).click();
      expect(await detail.textContent()).toContain("0 new comments");
      expect(await detail.textContent()).toContain("0 unresolved threads");
      await detail.getByText(/^Change areas/).click();
      expect(
        await detail.getByText("Authorization", { exact: true }).isVisible(),
      ).toBe(true);
      expect(await detail.getByText(/High risk/).isVisible()).toBe(true);
      expect(await detail.getByText("Cache", { exact: true }).isVisible()).toBe(
        true,
      );
      await detail.getByText(/^Activity intervals/).click();
      expect(await detail.getByText("Recorded hold").isVisible()).toBe(true);
      expect(await detail.getByText("30 min").isVisible()).toBe(true);
      expect(problems).toEqual([]);
    } finally {
      await context.close();
    }
  },
  TIMEOUT,
);

browserIt(
  "Merge preview stays in Merge and Move first stays in Work until reset or reload",
  async () => {
    const { page, context } = await openRelay("merge");
    try {
      const ranking = page.getByRole("list", { name: "Merge order" });
      await shows(page, ".relayMergeOrder");
      const first = () =>
        ranking.locator(".relayMergeTitle").first().textContent();
      const selectLease = () =>
        ranking
          .getByRole("link", { name: "Keep the lease on restart" })
          .click();
      const price = "Cache the price list for an hour";
      const lease = "Keep the lease on restart";
      expect(await first()).toBe(price);
      const filter = page.getByRole("searchbox", {
        name: "Filter this view's cards",
      });
      await filter.fill("lease");
      await ranking
        .getByRole("link", { name: price })
        .waitFor({ state: "hidden" });
      expect(await ranking.getByRole("link", { name: lease }).isVisible()).toBe(
        true,
      );
      await filter.clear();
      await selectLease();
      await page.getByRole("button", { name: "Preview first" }).click();
      expect(await ranking.textContent()).toContain("Merged in preview");
      expect(await ranking.textContent()).toContain("Recheck needed");
      expect(await first()).toBe(price);
      await openView(page, "Work");
      const work = page.getByRole("list", { name: "Work queue" });
      await work.getByRole("link", { name: lease }).click();
      const detail = page.getByRole("complementary", { name: "Work details" });
      await detail.getByRole("link", { name: /Pick 2/ }).waitFor();
      expect(await detail.textContent()).toContain("Pick 2");
      await detail.getByRole("link", { name: /Pick 2/ }).click();
      expect(await ranking.textContent()).not.toContain("Merged in preview");
      await page.getByRole("button", { name: "Move first" }).click();
      expect(await first()).toBe(lease);
      await openView(page, "Work");
      const workTitles = () =>
        work.locator(".relayWorkTitle").allTextContents();
      expect((await workTitles()).indexOf(lease)).toBeLessThan(
        (await workTitles()).indexOf(price),
      );
      await work.getByRole("link", { name: lease }).click();
      await detail.getByRole("link", { name: /Pick 1/ }).waitFor();
      expect(await detail.textContent()).toContain("Pick 1");
      await detail.getByRole("link", { name: /Pick 1/ }).click();
      await page.getByRole("button", { name: "Reset", exact: true }).click();
      expect(await first()).toBe(price);
      await selectLease();
      await page.getByRole("button", { name: "Move first" }).click();
      await page.reload();
      await shows(page, ".relayMergeOrder");
      expect(await first()).toBe(price);
    } finally {
      await context.close();
    }
  },
  TIMEOUT,
);

browserIt(
  "Merge shows exact evidence, cross-host rechecks and refreshed head and base revisions",
  async () => {
    const { page, context, refresh } = await openRelay("merge");
    try {
      await shows(page, ".relayMergeOrder");
      const detail = page.getByRole("complementary", { name: "Merge details" });
      await page
        .getByRole("list", { name: "Merge order" })
        .getByRole("link", { name: "Cache the price list for an hour" })
        .click();
      const original = relayWorkLine();
      const lead = original.ready?.[0];
      if (!lead?.mergeEvidence) throw new Error("Missing ready fixture");
      expect(await detail.textContent()).toContain(lead.head);
      expect(await detail.textContent()).toContain("main");
      expect(await detail.textContent()).toContain(RELAY_BASE);
      expect(await detail.textContent()).toContain("Observed");
      expect(await detail.textContent()).toContain("PR #1201");
      expect(await detail.textContent()).not.toContain("PR #448");
      expect(await detail.textContent()).toContain("src/cache.ts");
      expect(await detail.textContent()).toContain("Shared files to recheck");
      expect(await detail.textContent()).not.toContain("Conflict confirmed");
      expect(await detail.textContent()).toContain(
        "Pickup still depends on other eligibility checks",
      );
      await page.getByRole("button", { name: "Preview first" }).click();
      const observedAt = "2026-11-03T16:46:00.000Z";
      await refresh({
        ...original,
        ready: (original.ready ?? []).map((row) =>
          row.mergeEvidence
            ? {
                ...row,
                mergeEvidence: { ...row.mergeEvidence, observedAt },
              }
            : row,
        ),
      });
      await shows(
        page,
        `[aria-label="Merge details"] time[datetime="${observedAt}"]`,
      );
      expect(await detail.textContent()).toContain("Simulated outcome");
      const newHead = "d".repeat(40);
      await refresh({
        ...original,
        ready: (original.ready ?? []).map((row) => {
          if (!row.mergeEvidence) return row;
          const head = row.pr === lead.pr ? newHead : row.head;
          return {
            ...row,
            head,
            command: row.command?.replace(row.head, head) ?? null,
            mergeEvidence: {
              ...row.mergeEvidence,
              head,
              baseHead: RELAY_NEXT_BASE,
              observedAt: "2026-11-03T16:47:00.000Z",
            },
          };
        }),
      });
      await until(
        "refreshed base revision appears",
        async () =>
          (await detail.textContent())?.includes(RELAY_NEXT_BASE) === true,
      );
      expect(await detail.textContent()).toContain(newHead);
      expect(await detail.locator(".mCommand").textContent()).toContain(
        `--match-head-commit ${newHead}`,
      );
      expect(await detail.textContent()).not.toContain("Simulated outcome");
    } finally {
      await context.close();
    }
  },
  TIMEOUT,
);

browserIt(
  "stale head proof withdraws merge commands from the board, keys and an open palette",
  async () => {
    const { page, context, refresh } = await openRelay("merge");
    try {
      await shows(page, ".relayMergeOrder");
      await context.grantPermissions(["clipboard-read", "clipboard-write"]);
      await page.evaluate(() => navigator.clipboard.writeText("previous text"));
      await page.keyboard.press("Control+k");
      const palette = page.getByRole("dialog", { name: "Command palette" });
      await palette.getByRole("combobox").fill("merge command #461");
      expect(await palette.getByRole("option").textContent()).toContain(
        "Copy the merge command",
      );
      const line = relayWorkLine();
      await refresh({
        ...line,
        ready: (line.ready ?? []).map((row) =>
          row.pr === 461 ? { ...row, head: "d".repeat(40) } : row,
        ),
      });
      const recheck = page.getByRole("region", {
        name: "Recheck before merging",
      });
      await shows(page, ".relayMergeRecheck");
      await page.keyboard.press("Enter");
      await palette.waitFor({ state: "hidden" });
      const item = recheck.getByRole("group", { name: "PR #461", exact: true });
      expect(await item.textContent()).toContain("The head has changed");
      expect(await item.getAttribute("data-command")).toBeNull();
      expect(
        await item.getByRole("button", { name: /Copy.*merge command/ }).count(),
      ).toBe(0);
      await item.focus();
      await page.keyboard.press("c");
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(
        "previous text",
      );
      await openView(page, "Work");
      await page
        .getByRole("list", { name: "Work queue" })
        .getByRole("link", { name: "Cache the price list for an hour" })
        .click();
      await page
        .getByRole("complementary", { name: "Work details" })
        .getByText("Recheck needed", { exact: true })
        .waitFor();
      expect(await page.locator(".flash").textContent()).not.toContain("#461");
    } finally {
      await context.close();
    }
  },
  TIMEOUT,
);

browserIt(
  "a fresh legacy command remains available until the report goes stale",
  async () => {
    const line = relayWorkLine();
    const legacy = {
      ...line,
      ready: (line.ready ?? []).map(
        ({ mergeEvidence: _evidence, ...row }) => row,
      ),
    };
    const { page, context, refresh } = await openRelay("merge", LAPTOP, legacy);
    try {
      await shows(page, ".mCard");
      const pin = page.locator("[data-command*='--match-head-commit']");
      expect(await pin.count()).toBe(2);
      await refresh({ ...legacy, startedAt: "2026-11-03T08:45:00.000Z" });
      await shows(page, ".relayMergeRecheck");
      expect(await pin.count()).toBe(0);
      expect(
        await page
          .getByRole("region", { name: "Recheck before merging" })
          .textContent(),
      ).toContain("The dispatcher report is stale");
      await openView(page, "Work");
      expect(await page.locator(".flash").count()).toBe(0);
    } finally {
      await context.close();
    }
  },
  TIMEOUT,
);

browserIt(
  "a malformed hash explains the detail link and leaves the list available",
  async () => {
    const { page, context } = await openRelay("merge");
    try {
      await shows(page, ".relayMergeOrder");
      await page.evaluate(() => {
        location.hash = "#merge/%E0%A4%A";
      });
      await page
        .getByText("This detail link is invalid.", { exact: true })
        .waitFor({ timeout: 5000 });
      expect(
        await page
          .getByRole("complementary", { name: "Merge details" })
          .count(),
      ).toBe(0);
      await page
        .getByRole("list", { name: "Merge order" })
        .getByRole("link", { name: "Keep the lease on restart" })
        .click();
      await page
        .getByRole("complementary", { name: "Merge details" })
        .getByRole("heading", { name: "Keep the lease on restart" })
        .waitFor();
      expect(
        await page
          .getByText("This detail link is invalid.", { exact: true })
          .count(),
      ).toBe(0);
    } finally {
      await context.close();
    }
  },
  TIMEOUT,
);

browserIt(
  "Work and Merge drill into details with back links at 320 pixels",
  async () => {
    const { page, context } = await openRelay("work", SMALL_PHONE);
    try {
      await shows(page, ".relayWork");
      const work = page.getByRole("list", { name: "Work queue" });
      await work
        .getByRole("link", { name: "Cache the price list for an hour" })
        .click();
      await work.waitFor({ state: "hidden" });
      expect(await work.isVisible()).toBe(false);
      await page
        .getByRole("link", { name: /All work/, exact: false })
        .last()
        .click();
      await work.waitFor({ state: "visible" });
      expect(await work.isVisible()).toBe(true);
      await openView(page, "Merge");
      const ranking = page.getByRole("list", { name: "Merge order" });
      await ranking
        .getByRole("link", { name: "Cache the price list for an hour" })
        .click();
      await ranking.waitFor({ state: "hidden" });
      expect(await ranking.isVisible()).toBe(false);
      const detail = page.getByRole("complementary", { name: "Merge details" });
      await detail.getByRole("link", { name: "All ready changes" }).click();
      await ranking.waitFor({ state: "visible" });
      expect(await ranking.isVisible()).toBe(true);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBe(SMALL_PHONE.width);
      expect(await shortControls(page)).toEqual([]);
    } finally {
      await context.close();
    }
  },
  TIMEOUT,
);
