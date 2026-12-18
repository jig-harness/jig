/**
 * Checks every scenario in each card view, at a fixed width and theme per file.
 * Set DASHBOARD_SHOTS to also write images of the rendered views.
 */
import { describe, expect } from "bun:test";
import type { Page } from "playwright-core";
import {
  bottomOf,
  CONNECTION_LOST,
  loseServer,
  open,
  REFUSAL_LOAD,
  type Served,
  settled,
  shoot,
  shortControls,
  shows,
  start,
  until,
  type Watched,
} from "./browser-page.ts";
import {
  type browserSuite,
  CARD_VIEWS,
  LONG_VIEW,
  openView,
  TIMEOUT,
  TOKEN,
  WRONG_TOKEN,
} from "./browser-suite.ts";
import { SCENARIOS, type ScenarioId } from "../fixtures.ts";

type BrowserSuite = Awaited<ReturnType<typeof browserSuite>>;

/** The address a scenario's checks open: a wrong token is the point of `token`, a narrowed view of `long`. */
function addressOf(server: Served, scenario: ScenarioId): string {
  if (scenario === "token") return server.url.replace(TOKEN, WRONG_TOKEN);
  return scenario === "long" ? `${server.url}&${LONG_VIEW}` : server.url;
}

/** How fresh each scenario's strip must say the page is. */
const TICK_FACT: Record<ScenarioId, RegExp> = {
  quiet: /^Updated 2 min ago$/,
  loud: /^Updated 2 min ago$/,
  merge: /^Updated 2 min ago$/,
  hung: /^Updated 2 min ago$/,
  queue: /^Updated 2 min ago$/,
  stopped: /^Updated 47 min ago · overdue$/,
  gone: /^Updated 7 min ago · offline$/,
  token: /^Not read: the server refused$/,
  empty: /^No tick yet$/,
  long: /^Updated 2 min ago$/,
  picks: /^Updated 2 min ago$/,
  partial: /^Updated 2 min ago$/,
  linked: /^Updated 2 min ago$/,
  overload: /^Updated 2 min ago$/,
  capacity: /^Updated 2 min ago$/,
  "capacity-bottleneck": /^Updated 2 min ago$/,
};

/** What each scenario's answer must say first. */
const ANSWER: Partial<Record<ScenarioId, RegExp>> = {
  quiet: /Nothing needs a person\./,
  loud: /8 need a person.*Oldest.*PR #456/s,
  merge: /8 need a person.*Oldest.*PR #456/s,
  hung: /5 need a person.*Oldest.*PR #460/s,
  queue: /1 needs a person.*Oldest.*#231/s,
  stopped: /Nothing needed a person at the 16:00 tick\./,
  gone: /8 needed a person at the 16:40 tick\..*Oldest.*PR #456/s,
  empty: /No tick has run on this host\./,
  long: /Nothing needs a person\./,
  picks: /3 need a person.*Oldest.*PR #501/s,
  partial: /1 needs a person.*Oldest.*#240/s,
  linked: /9 need a person.*Oldest.*PR #456/s,
  overload: /Nothing needs a person\./,
};

type Viewport = { width: number; height: number };
type Theme = "light" | "dark";

/** The other theme, which the device asks for so a forced one is seen to win. */
const DEVICE_THEME = { light: "dark", dark: "light" } as const;

/** Opens one cell of the matrix: a scenario at a width, with its theme forced. */
async function openCell(
  scenario: ScenarioId,
  viewport: Viewport,
  theme: Theme,
  { requireBrowser, served }: BrowserSuite,
): Promise<{ server: Served; watched: Watched }> {
  // The server gone is a state a page reaches, so this scenario's server is its own to stop.
  const server =
    scenario === "gone" ? await start(scenario) : await served(scenario);
  const address = addressOf(server, scenario);
  // The refusal has no script to read a forced theme, so it follows the device.
  const watched =
    scenario === "token"
      ? await open(requireBrowser(), server.origin, address, viewport, theme, [
          REFUSAL_LOAD,
        ])
      : await open(
          requireBrowser(),
          server.origin,
          `${address}&theme=${theme}`,
          viewport,
          DEVICE_THEME[theme],
          [CONNECTION_LOST],
        );
  return { server, watched };
}

/** Waits until a cell's strip says how fresh it is and the page has settled. */
async function cellSettled(page: Page, scenario: ScenarioId): Promise<void> {
  await shows(page, ".tick .fresh");
  await until("the strip states its fact", async () =>
    TICK_FACT[scenario].test(
      ((await page.locator(".tick").innerText()) ?? "").trim(),
    ),
  );
  if (scenario !== "token") await shows(page, "main :is(h1, h2)");
  await settled(page);
}

/** What every cell shows: no overflow, the forced theme, and the strip in view. */
async function expectFrame(
  page: Page,
  viewport: Viewport,
  theme: Theme,
): Promise<void> {
  const overflow = await page.evaluate(
    () =>
      document.documentElement.scrollWidth -
      document.documentElement.clientWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  const background = await page.evaluate(
    () =>
      getComputedStyle(document.querySelector(".dd") as Element)
        .backgroundColor,
  );
  expect(background).toBe(
    theme === "dark" ? "rgb(8, 17, 28)" : "rgb(244, 248, 250)",
  );
  expect(await page.locator(".tick").isVisible()).toBe(true);
  expect(await bottomOf(page, ".tick")).toBeLessThan(viewport.height);
}

/** No two cards side by side: every card the view shows starts at one left edge, each below the one before. */
async function expectOneColumn(page: Page): Promise<void> {
  const boxes = await page.locator("[data-card]:visible").evaluateAll((cards) =>
    cards.map((c) => {
      const r = c.getBoundingClientRect();
      return { left: Math.round(r.left), top: r.top, bottom: r.bottom };
    }),
  );
  for (const [i, box] of boxes.entries()) {
    const before = boxes[i - 1];
    if (before === undefined) continue;
    expect(box.left).toBe(boxes[0]?.left ?? box.left);
    expect(box.top).toBeGreaterThanOrEqual(before.bottom - 1);
  }
}

/** What a phone also shows: every control tall enough, and the answer above the fold. */
async function expectPhone(
  page: Page,
  viewport: Viewport,
  scenario: ScenarioId,
): Promise<void> {
  expect(await shortControls(page)).toEqual([]);
  if (ANSWER[scenario] !== undefined)
    expect(await bottomOf(page, ".answer")).toBeLessThanOrEqual(
      viewport.height,
    );
}

async function expectCardViews(
  page: Page,
  scenario: ScenarioId,
  viewport: Viewport,
  theme: Theme,
  phone: boolean,
): Promise<void> {
  for (const label of CARD_VIEWS) {
    await openView(page, label);
    await shows(page, "main :is(h1, h2)");
    await settled(page);
    await shoot(
      page,
      `${scenario}-${viewport.width}-${theme}-${label.split(" ")[0]?.toLowerCase()}`,
    );
    await expectFrame(page, viewport, theme);
    await expectOneColumn(page);
    if (label === "Needs you") {
      const answer = ANSWER[scenario];
      if (answer !== undefined)
        expect(await page.locator(".answer").innerText()).toMatch(answer);
      if (phone) await expectPhone(page, viewport, scenario);
    } else if (phone) expect(await shortControls(page)).toEqual([]);
  }
}

export function testScenarioMatrix(
  suite: BrowserSuite,
  name: "phone" | "laptop",
  viewport: Viewport,
  theme: Theme,
): void {
  const { browserIt } = suite;
  describe("every scenario, at each width and in each theme", () => {
    for (const scenario of SCENARIOS)
      browserIt(
        `${scenario} on a ${name}, ${theme}`,
        async () => {
          const { server, watched } = await openCell(
            scenario,
            viewport,
            theme,
            suite,
          );
          const { page } = watched;
          try {
            if (scenario === "gone") await loseServer(page, server);
            await cellSettled(page, scenario);
            if (scenario !== "token")
              await expectCardViews(
                page,
                scenario,
                viewport,
                theme,
                name === "phone",
              );
            else {
              await shoot(page, `${scenario}-${viewport.width}-${theme}`);
              await expectFrame(page, viewport, theme);
            }
            expect(watched.otherOrigins).toEqual([]);
            expect(watched.problems).toEqual([]);
          } finally {
            await watched.context.close();
            if (scenario === "gone") await server.stop();
          }
        },
        TIMEOUT,
      );
  });
}
