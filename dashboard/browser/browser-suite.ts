/**
 * What each browser test file sets up once, at its top level: Chromium launched
 * or the reason it was not, the fixture servers its checks start, and both
 * closed after the file's checks.
 */
import { afterAll, expect, it } from "bun:test";
import { type Browser, chromium, type Page } from "playwright-core";
import { Defect } from "../../plugin/shared/errors.ts";
import { chromiumPath, type Served, start, until } from "./browser-page.ts";
import type { ScenarioId } from "../fixtures.ts";
import { FIXTURE_TOKEN } from "../serve-fixture.ts";

export const TOKEN = FIXTURE_TOKEN;
export const TIMEOUT = 60_000;
export const WRONG_TOKEN = "wrong-token";
export const LONG_VIEW =
  "window=30d&repo=example-org/web&class=gates+failed&reason=conflict";

/** Card views by their tab labels. */
export const CARD_VIEWS = [
  "Merge",
  "Needs you",
  "Running",
  "Queue",
  "History",
] as const;

export const PHONE = { width: 390, height: 844 };
export const SMALL_PHONE = { width: 320, height: 568 };
export const LAPTOP = { width: 1440, height: 900 };
export const DESKTOP_WIDE = { width: 1920, height: 1080 };

export async function browserSuite() {
  let browser: Browser | undefined;
  let missing = "";
  const executablePath = chromiumPath();
  if (executablePath === null) missing = "no Chromium in the Playwright cache";
  else
    try {
      browser = await chromium.launch({ executablePath, headless: true });
    } catch (error) {
      missing =
        error instanceof Error ? (error.message.split("\n")[0] ?? "") : "";
    }

  afterAll(async () => {
    await browser?.close();
  });

  if (!browser && process.env.JIG_REQUIRE_BROWSER === "1")
    it("a browser is available where one is required", () => {
      // JIG_REQUIRE_BROWSER=1 makes a missing browser fail instead of skip; the
      // failure names why none was found.
      expect({ chromium: missing }).toEqual({ chromium: "found" });
    });
  else if (!browser)
    console.warn(
      `dispatch-dashboard browser checks: skipped (${missing}). Set JIG_REQUIRE_BROWSER=1 to make this an error.`,
    );

  /** The browser, inside a check that only runs when there is one; called elsewhere, a bug. */
  const requireBrowser = (): Browser => {
    if (browser === undefined) throw new Defect("no browser");
    return browser;
  };

  const running = new Map<ScenarioId, Promise<Served>>();
  const served = (scenario: ScenarioId): Promise<Served> => {
    const known = running.get(scenario);
    if (known !== undefined) return known;
    const started = start(scenario);
    running.set(scenario, started);
    return started;
  };

  afterAll(async () => {
    // Every fixture server is stopped, even when one fails to stop: stopping
    // them together keeps one stalled server from leaving the rest running.
    const results = await Promise.allSettled(
      [...running.values()].map(async (server) => (await server).stop()),
    );
    const failure = results.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failure !== undefined) throw failure.reason;
  });

  return {
    browserIt: browser ? it : it.skip,
    requireBrowser,
    served,
    executablePath,
  };
}

const VIEW_ALIASES: Record<string, string> = {
  "Needs you": "needs",
  Inbox: "needs",
  Capacity: "capacity",
  Health: "capacity",
  Work: "work",
  "All work": "work",
  Merge: "merge",
  Running: "running",
  Queue: "queue",
  History: "history",
  Help: "help",
};

/** Opens a view by its Relay navigation tab (and Work sub-tab when applicable), as a person does. */
export async function openView(page: Page, label: string): Promise<void> {
  const id = VIEW_ALIASES[label];
  if (id === "running" || id === "queue") {
    const sub = page.locator(`.viewTab[data-view="${id}"]`);
    if (!(await sub.isVisible())) {
      await page.locator('.relayTab[data-relay-tab="work"]').click();
      await sub.waitFor({ state: "visible" });
    }
    await sub.click();
    await until(
      `the ${label} tab is current`,
      async () => (await sub.getAttribute("aria-current")) === "page",
    );
    return;
  }
  const tab =
    id !== undefined
      ? page.locator(`.viewTab[data-view="${id}"]`).first()
      : page.locator(".viewTab", { hasText: label }).first();
  await tab.click();
  await until(
    `the ${label} tab is current`,
    async () => (await tab.getAttribute("aria-current")) === "page",
  );
}
