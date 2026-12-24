import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import type { AccountBudget } from "../../packages/protocol/src/contract/entry.ts";
import { buildPackage } from "./build-package.ts";
import { openHealth } from "./dashboard-browser-fixture.ts";
import {
  enrollmentScratch,
  openHost,
  ORIGIN,
  signedBy,
} from "./hub-enrollment-fixture.ts";
import { frame, terms } from "./hub-viewer-requests.ts";
import { ISSUE, openWork, storeWork } from "./hub-work-fixture.ts";

const ROOT = join(import.meta.dirname, "../..");

function budgets(nowMs: number, spentUntilMs: number): AccountBudget[] {
  const account = (
    name: string,
    extra: Partial<AccountBudget> = {},
  ): AccountBudget => ({
    name,
    provider: "anthropic",
    shared: false,
    windows: [],
    limitUntilMs: null,
    readAtMs: null,
    ...extra,
  });
  const hour = 3_600_000;
  const window = (
    usedPercent: number,
    resetsAtMs: number,
    extra: Partial<AccountBudget["windows"][number]> = {},
  ): AccountBudget["windows"][number] => ({
    name: "weekly",
    usedPercent,
    resetsAtMs,
    durationMs: 7 * 24 * hour,
    reservePercent: null,
    ...extra,
  });
  return [
    account("Cedar", {
      shared: true,
      readAtMs: nowMs - 8 * hour,
      noReading: "access-expired",
      models: ["claude-opus", "claude-sonnet"],
      windows: [window(91, nowMs + hour, { reservePercent: 10 })],
    }),
    account("Harbor", {
      provider: "openai",
      readAtMs: nowMs - 60_000,
      windows: [window(24, nowMs + 96 * hour)],
    }),
    account("Spent", {
      provider: "openai",
      readAtMs: nowMs - 60_000,
      limitUntilMs: spentUntilMs,
      windows: [window(100, spentUntilMs)],
    }),
    account("Ended", { noReading: "sign-in-ended" }),
    account("Juniper", {
      provider: "google",
      readAtMs: nowMs - 60_000,
      windows: [
        window(99, nowMs + 12 * hour, { group: "gemini" }),
        window(75, nowMs + 3 * hour, {
          name: "short",
          durationMs: 5 * hour,
          group: "gemini",
          reservePercent: 10,
        }),
        window(70, nowMs + 96 * hour, { group: "claude-gpt", applies: false }),
      ],
    }),
    account("Gateway", {
      provider: "openscale",
      noReading: "no-limit-published",
    }),
    account("Studio", {
      readAtMs: nowMs - 60_000,
      windows: [
        window(50, nowMs + 84 * hour),
        window(25, nowMs + 2 * hour, { name: "short", durationMs: 5 * hour }),
      ],
    }),
    account("Workshop", {
      readAtMs: nowMs - 60_000,
      windows: [window(6, nowMs + 165 * hour)],
    }),
    account("Night shift", { noReading: "not-read-yet" }),
  ];
}

test("Jig Health puts accounts first at desktop and phone widths with a shared runway and keyboard disclosure", async () => {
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
  const tell = (hostSampleSeq: number, waiting: boolean) =>
    signedBy(
      host,
      hub.pin,
      scratch.clock,
      "/v1/status",
      frame("host.status", {
        hostSampleSeq,
        sampledAtMs: scratch.clock.now(),
        totalSlots: 4,
        availableSlots: 2,
        activeAttempts: 0,
        degraded: true,
        accountBudgets: budgets(nowMs, untilMs),
        quotaWaits: waiting ? [{ workId: ISSUE, untilMs }] : [],
      }),
    )();
  expect((await tell(1, true)).status).toBe(200);
  await using health = await openHealth(hub);
  const { page } = health;
  const list = page.locator(".budget-list");
  const rows = list.locator("summary");
  await rows.first().waitFor({ timeout: 8_000 });
  expect(await rows.count()).toBe(10);
  expect(await list.locator(".notice").textContent()).toContain(
    "1 item in sample/widgets waits for Spent to reset",
  );
  expect(
    await page
      .locator(".fleet-health > :visible:not(.health-alerts)")
      .first()
      .evaluate((node) => node.classList.contains("budget-list")),
  ).toBe(true);
  expect(await rows.first().textContent()).toContain("Limit reached");
  expect(await list.getByText("Sign in again", { exact: true }).count()).toBe(
    1,
  );
  const sign = page.locator("nav .count.health").first();
  await sign.waitFor({ timeout: 8_000 });
  expect(await sign.textContent()).toContain("Work waits for account capacity");

  const stale = rows.filter({ hasText: "Cedar" });
  const gemini = rows.filter({ hasText: "Gemini models" });
  const claude = rows.filter({ hasText: "Claude and GPT models" });
  expect(await stale.locator(".budget-band, .budget-gap").count()).toBe(0);
  expect(await gemini.ariaSnapshot()).toContain("Reaches reserve");
  expect(await gemini.ariaSnapshot()).toContain("Five-hour limit");
  expect(await gemini.locator(".budget-facts").textContent()).toContain(
    "Forecast back",
  );
  expect(await gemini.locator(".budget-reset-mark").count()).toBe(2);
  expect(await claude.ariaSnapshot()).toContain("Runs out");
  expect(await rows.filter({ hasText: "Harbor" }).textContent()).toContain(
    "left at reset",
  );
  expect(await rows.filter({ hasText: "Studio" }).textContent()).toContain(
    "On pace",
  );
  const workshop = rows.filter({ hasText: "Workshop" });
  expect(await workshop.textContent()).toContain(
    "94% left · Too early to forecast",
  );
  expect(
    await workshop.locator(".budget-provisional, .budget-after-reset").count(),
  ).toBe(2);
  expect(await list.locator(".budget-highlights").textContent()).toContain(
    "Workshop has the most room now",
  );
  for (const width of [360, 390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page
        .locator("html")
        .evaluate((root) => root.scrollWidth <= root.clientWidth),
    ).toBe(true);
    await stale.focus();
    await page.keyboard.press("Enter");
    expect(
      await list
        .locator("details[open]")
        .getByText("Jig keeps 10% in reserve for other work.")
        .isVisible(),
    ).toBe(true);
    expect(
      await page.getByText("Models: claude-opus, claude-sonnet").isVisible(),
    ).toBe(true);
    expect(
      await page.getByText("Usage was last read 8h ago.").isVisible(),
    ).toBe(true);
    expect(await stale.ariaSnapshot()).toContain("No current forecast");
    expect(await list.locator("details[open]").textContent()).not.toMatch(
      /\b(?:false|undefined)\b/,
    );
    await page.keyboard.press("Enter");
    await gemini.focus();
    await page.keyboard.press("Space");
    expect(
      await list
        .locator("details[open]")
        .getByText("Jig keeps 10% in reserve for other work.")
        .isVisible(),
    ).toBe(true);
    expect(await list.locator("details[open] .budget-clock").count()).toBe(2);

    const output = process.env.JIG_ACCOUNT_BUDGET_SCREENSHOTS;
    if (output) mkdirSync(output, { recursive: true });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.locator(`html[data-theme="${colorScheme}"]`).waitFor();
      if (output && width !== 360) {
        const panel = await list.boundingBox();
        if (!panel) throw new Error("Accounts panel is hidden");
        await page.setViewportSize({
          width,
          height: Math.ceil(panel.height) + 360,
        });
        await list.screenshot({
          path: join(output, `accounts-${width}-${colorScheme}.png`),
        });
      }
    }
    await page.keyboard.press("Space");
  }

  expect((await tell(2, false)).status).toBe(200);
  await sign.waitFor({ state: "hidden", timeout: 8_000 });
  expect(await rows.first().textContent()).toContain("Limit reached");
}, 30_000);
