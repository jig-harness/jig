import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "playwright-core";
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
// Limits from measured step times. On a hosted runner the setup took 11 s,
// 10.6 s of it to open Health, and no case took 1 s. On a machine whose test
// was held to 15% of one CPU the setup took up to 13 s, a case on the open
// page up to 5.3 s, and the Hub took up to 25 s to record a status report.
/** Build, Hub, host and Health page, shared by every case below. */
const SETUP_MS = 60_000;
/** One case on the open page. */
const CASE_MS = 30_000;
/** A case that waits for the Hub to record a status report. */
const REPORT_CASE_MS = 60_000;
/** Until the page shows what the Hub holds: the sign once took 10 s to go. */
const SHOWN_MS = 20_000;
/** Room left before a limit to stop the stalled step and name it. */
const NAMING_MS = 2_000;
const WIDTHS = [360, 390, 1280] as const;
const THEMES = ["light", "dark"] as const;

type Step = <T>(name: string, run: () => Promise<T>) => Promise<T>;

/** Every step's measured time, printed once after the last case. */
const times: string[] = [];
/**
 * The first stall. A stalled step keeps running on the shared page, so no
 * later case uses that page.
 */
let stalledIn: string | undefined;

/**
 * Runs one case's steps and measures each. A failed step names itself; one
 * still running shortly before the case's limit fails with its name and the
 * times of the steps before it, so a slow run and a stuck one look different.
 */
async function timed(
  limitMs: number,
  body: (step: Step) => Promise<void>,
): Promise<void> {
  const started = performance.now();
  const finished: string[] = [];
  let current = "before the first step";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stall: Error | undefined;
  const stalled = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      stall = new Error(
        `stalled in "${current}" after ${Math.round(performance.now() - started)} ms; finished steps: ${finished.join(", ") || "none"}`,
      );
      // Printed at once too: closing the browser after the stall may itself
      // run into the limit and hide the thrown message.
      console.error(stall.message);
      stalledIn ??= stall.message;
      reject(stall);
    }, limitMs - NAMING_MS);
  });
  stalled.catch(() => undefined);
  const step: Step = async (name, run) => {
    current = name;
    const stepStarted = performance.now();
    const took = () => Math.round(performance.now() - stepStarted);
    try {
      const result = await Promise.race([run(), stalled]);
      const time = `${name} ${took()} ms`;
      finished.push(time);
      times.push(time);
      return result;
    } catch (cause) {
      if (cause === stall) throw cause;
      throw new Error(`${name} failed after ${took()} ms`, { cause });
    }
  };
  try {
    await Promise.race([body(step), stalled]);
  } finally {
    clearTimeout(timer);
  }
}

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

const opened = new AsyncDisposableStack();

/** Keeps what a step opened for `afterAll`, also when it opens after a stall. */
async function own<T extends AsyncDisposable>(opening: Promise<T>): Promise<T> {
  const value = await opening;
  if (opened.disposed) await value[Symbol.asyncDispose]();
  else opened.use(value);
  return value;
}
let health:
  | { page: Page; clearWait(): Promise<{ status: number }> }
  | undefined;

function openPage() {
  if (stalledIn)
    throw new Error(`the shared page is not used after a stall: ${stalledIn}`);
  if (!health) throw new Error("Health did not open: see the setup's error");
  const { page, clearWait } = health;
  const list = page.locator(".budget-list");
  const rows = list.locator("summary");
  return {
    page,
    clearWait,
    list,
    rows,
    sign: page.locator("nav .count.health").first(),
    stale: rows.filter({ hasText: "Cedar" }),
    gemini: rows.filter({ hasText: "Gemini models" }),
  };
}

beforeAll(
  () =>
    timed(SETUP_MS, async (step) => {
      const scratch = opened.use(enrollmentScratch({ realTime: true }));
      const dir = join(scratch.directory, "relay");
      const { digest } = await step("build the app", () =>
        buildPackage(ROOT, "packages/app", dir),
      );
      const hub = await step("open the Hub", () =>
        own(
          openWork(scratch, {
            relay: loadRelay(dir, digest),
            dashboardOrigin: ORIGIN,
          }),
        ),
      );
      const host = await step("join a host", async () => {
        await hub.admin.allowViewer({
          ...terms,
          capabilities: ["work.read", "health.read"],
          fleetScope: "all",
        });
        return await openHost(scratch, hub).join();
      });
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
              waiting: {
                status: "waiting",
                reasons: [{ code: "capacity-limit" }],
              },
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
      await step("report budgets", async () => {
        expect((await tell(1, true)).status).toBe(200);
      });
      const { page } = await own(openHealth(hub, step));
      health = { page, clearWait: () => tell(2, false) };
    }),
  SETUP_MS,
);

afterAll(async () => {
  await opened.disposeAsync();
  console.log(`account budgets steps: ${times.join(", ")}`);
}, SETUP_MS);

test(
  "Jig Health puts accounts first with a shared runway",
  () =>
    timed(CASE_MS, async (step) => {
      const { page, list, rows, sign, stale, gemini } = openPage();
      await step("show the accounts", async () => {
        await rows.first().waitFor({ timeout: SHOWN_MS });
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
        expect(
          await list.getByText("Sign in again", { exact: true }).count(),
        ).toBe(1);
        await sign.waitFor({ timeout: SHOWN_MS });
        expect(await sign.textContent()).toContain(
          "Work waits for account capacity",
        );
      });
      await step("read the forecasts", async () => {
        const claude = rows.filter({ hasText: "Claude and GPT models" });
        expect(await stale.locator(".budget-band, .budget-gap").count()).toBe(
          0,
        );
        expect(await gemini.ariaSnapshot()).toContain("Reaches reserve");
        expect(await gemini.ariaSnapshot()).toContain("Five-hour limit");
        expect(await gemini.locator(".budget-facts").textContent()).toContain(
          "Forecast back",
        );
        expect(await gemini.locator(".budget-reset-mark").count()).toBe(2);
        expect(await claude.ariaSnapshot()).toContain("Runs out");
        expect(
          await rows.filter({ hasText: "Harbor" }).textContent(),
        ).toContain("left at reset");
        expect(
          await rows.filter({ hasText: "Studio" }).textContent(),
        ).toContain("On pace");
        const workshop = rows.filter({ hasText: "Workshop" });
        expect(await workshop.textContent()).toContain(
          "94% left · Too early to forecast",
        );
        expect(
          await workshop
            .locator(".budget-provisional, .budget-after-reset")
            .count(),
        ).toBe(2);
        expect(
          await list.locator(".budget-highlights").textContent(),
        ).toContain("Workshop has the most room now");
      });
    }),
  CASE_MS,
);

for (const width of WIDTHS)
  for (const colorScheme of THEMES)
    test(
      `Jig Health fits ${width} px in ${colorScheme} and opens accounts by keyboard`,
      () =>
        timed(CASE_MS, async (step) => {
          const { page, list, stale, gemini } = openPage();
          const at = `${width} px, ${colorScheme}`;
          await step(`${at}: size and theme`, async () => {
            // A case that failed may have left an account open.
            await list.evaluate((node) => {
              for (const open of node.querySelectorAll("details[open]"))
                open.removeAttribute("open");
            });
            await page.setViewportSize({ width, height: 900 });
            await page.emulateMedia({ colorScheme });
            await page.locator(`html[data-theme="${colorScheme}"]`).waitFor();
            expect(
              await page
                .locator("html")
                .evaluate((root) => root.scrollWidth <= root.clientWidth),
            ).toBe(true);
          });
          await step(`${at}: open Cedar by keyboard`, async () => {
            await stale.focus();
            await page.keyboard.press("Enter");
            expect(
              await list
                .locator("details[open]")
                .getByText("Jig keeps 10% in reserve for other work.")
                .isVisible(),
            ).toBe(true);
            expect(
              await page
                .getByText("Models: claude-opus, claude-sonnet")
                .isVisible(),
            ).toBe(true);
            expect(
              await page.getByText("Usage was last read 8h ago.").isVisible(),
            ).toBe(true);
            expect(await stale.ariaSnapshot()).toContain("No current forecast");
            expect(
              await list.locator("details[open]").textContent(),
            ).not.toMatch(/\b(?:false|undefined)\b/);
            await page.keyboard.press("Enter");
          });
          await step(`${at}: open Gemini by keyboard`, async () => {
            await gemini.focus();
            await page.keyboard.press("Space");
            expect(
              await list
                .locator("details[open]")
                .getByText("Jig keeps 10% in reserve for other work.")
                .isVisible(),
            ).toBe(true);
            expect(
              await list.locator("details[open] .budget-clock").count(),
            ).toBe(2);
          });
          const output = process.env.JIG_ACCOUNT_BUDGET_SCREENSHOTS;
          if (output && width !== 360)
            await step(`${at}: screenshot`, async () => {
              mkdirSync(output, { recursive: true });
              const panel = await list.boundingBox();
              if (!panel) throw new Error("Accounts panel is hidden");
              await page.setViewportSize({
                width,
                height: Math.ceil(panel.height) + 360,
              });
              await list.screenshot({
                path: join(output, `accounts-${width}-${colorScheme}.png`),
              });
            });
          await step(`${at}: close Gemini by keyboard`, () =>
            page.keyboard.press("Space"),
          );
        }),
      CASE_MS,
    );

test(
  "Jig Health drops the account sign when the wait ends",
  () =>
    timed(REPORT_CASE_MS, async (step) => {
      const { rows, sign, clearWait } = openPage();
      await step("clear the wait", async () => {
        expect((await clearWait()).status).toBe(200);
      });
      await step("hide the sign", async () => {
        await sign.waitFor({ state: "hidden", timeout: SHOWN_MS });
        expect(await rows.first().textContent()).toContain("Limit reached");
      });
    }),
  REPORT_CASE_MS,
);
