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
    reservePercent: null,
    ...extra,
  });
  return [
    account("Team Claude", {
      shared: true,
      readAtMs: nowMs - 8 * hour,
      noReading: "access-expired",
      models: ["claude-opus", "claude-sonnet"],
      windows: [window(91, nowMs + hour, { reservePercent: 10 })],
    }),
    account("Codex Team", {
      provider: "openai",
      readAtMs: nowMs - 60_000,
      windows: [window(47, nowMs + hour)],
    }),
    account("Spent", {
      provider: "openai",
      readAtMs: nowMs - 60_000,
      limitUntilMs: spentUntilMs,
      windows: [window(100, spentUntilMs)],
    }),
    account("Ended", { noReading: "sign-in-ended" }),
    account("Antigravity", {
      provider: "google",
      readAtMs: nowMs - 60_000,
      windows: [
        window(55, nowMs + 24 * hour, { group: "gemini", applies: true }),
        window(3, nowMs + 2 * hour, { group: "claude-gpt", applies: false }),
      ],
    }),
    account("Gateway", {
      provider: "openscale",
      noReading: "no-limit-published",
    }),
    ...["Studio", "Workshop", "Night shift"].map((name) =>
      account(name, { noReading: "not-read-yet" }),
    ),
  ];
}

test("Jig Health puts accounts first at desktop and phone widths with keyboard disclosure", async () => {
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
      availableSlots: 2,
      activeAttempts: 0,
      degraded: true,
      accountBudgets: budgets(nowMs, untilMs),
      quotaWaits: [{ workId: ISSUE, untilMs }],
    }),
  );
  expect((await tell()).status).toBe(200);
  await using health = await openHealth(hub);
  const { page } = health;
  const list = page.locator(".budget-list");
  const rows = list.locator("summary");
  await rows.first().waitFor({ timeout: 8_000 });
  expect(await rows.count()).toBe(9);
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

  const stale = rows.filter({ hasText: "Team Claude" });
  const agy = rows.filter({ hasText: "Antigravity" });
  for (const width of [360, 390, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await list
        .locator("summary, .budget-usage, .budget-timing")
        .evaluateAll((nodes) =>
          nodes.every(
            (node) =>
              node.scrollWidth <= node.clientWidth &&
              node.getBoundingClientRect().height <= 40,
          ),
        ),
    ).toBe(true);
    await stale.focus();
    await page.keyboard.press("Enter");
    expect(
      await page
        .getByText("Jig keeps 10% in reserve for other work.")
        .isVisible(),
    ).toBe(true);
    expect(
      await page.getByText("Models: claude-opus, claude-sonnet").isVisible(),
    ).toBe(true);
    expect(
      await page.getByText("Usage was last read 8h ago.").isVisible(),
    ).toBe(true);
    expect(await stale.ariaSnapshot()).toContain("Team Claude");
    expect(await list.locator("details[open]").textContent()).not.toMatch(
      /\b(?:false|undefined)\b/,
    );
    await page.keyboard.press("Enter");
    await agy.focus();
    await page.keyboard.press("Space");
    expect(
      await list.getByRole("heading", { name: "Gemini models" }).isVisible(),
    ).toBe(true);
    expect(
      await list
        .getByRole("heading", { name: "Claude and GPT models" })
        .isVisible(),
    ).toBe(true);
    expect(await agy.ariaSnapshot()).toContain(
      "Share used of the weekly limit",
    );
    await page.keyboard.press("Space");

    const output = process.env.JIG_ACCOUNT_BUDGET_SCREENSHOTS;
    if (!output) continue;
    mkdirSync(output, { recursive: true });
    for (const colorScheme of ["light", "dark"] as const) {
      await page.emulateMedia({ colorScheme });
      await page.locator(`html[data-theme="${colorScheme}"]`).waitFor();
      await page.screenshot({
        path: join(output, `after-${width}-${colorScheme}.png`),
        fullPage: true,
      });
    }
  }
  if (process.env.JIG_ACCOUNT_BUDGET_SCREENSHOTS) {
    await page.setViewportSize({ width: 390, height: 900 });
    await agy.click();
    await stale.click();
    await page.screenshot({
      path: join(
        process.env.JIG_ACCOUNT_BUDGET_SCREENSHOTS,
        "after-390-details.png",
      ),
      fullPage: true,
    });
  }
}, 30_000);
