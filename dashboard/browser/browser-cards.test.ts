import { describe, expect } from "bun:test";
import type { Locator, Page } from "playwright-core";
import { settled, shows, until } from "./browser-page.ts";
import { CARD_VIEW_IDS, cardOf, pageAt } from "./browser-cards.ts";
import {
  browserSuite,
  LAPTOP,
  PHONE,
  SMALL_PHONE,
  TIMEOUT,
} from "./browser-suite.ts";

const { browserIt, requireBrowser, served } = await browserSuite();

function expanded(card: Locator): Promise<string | null> {
  return card.locator(".disc").first().getAttribute("aria-expanded");
}

/**
 * A point on the card that is its own space: no link, button, field or text
 * control under it, nor within `MARGIN` pixels of it, nor the card's edge. A
 * browser moves a tap towards the nearest thing it takes for the target
 * (Chrome's touch adjustment), so a point near the edge can open the card
 * beside it, and one near a control can press the control.
 */
async function emptyPoint(card: Locator): Promise<{ x: number; y: number }> {
  const point = await card.evaluate((element) => {
    const MARGIN = 16;
    const box = element.getBoundingClientRect();
    const own =
      "a, button, input, select, textarea, label, summary, [role='button'], [role='option'], [role='combobox'], [data-no-toggle]";
    const isOwn = (x: number, y: number) => {
      const hit = document.elementFromPoint(x, y);
      return hit !== null && element.contains(hit) && hit.closest(own) === null;
    };
    for (let y = box.top + MARGIN; y < box.bottom - MARGIN; y += 4)
      for (let x = box.right - MARGIN; x > box.left + 40; x -= 8)
        if (
          [
            [0, 0],
            [-MARGIN, 0],
            [MARGIN, 0],
            [0, -MARGIN],
            [0, MARGIN],
          ].every(([dx = 0, dy = 0]) => isOwn(x + dx, y + dy))
        )
          return { x, y };
    return null;
  });
  if (point === null) throw new Error("the card has no space of its own");
  return point;
}

/** Each card's and tick row's chevron, left edge, on the view. */
function chevronLefts(page: Page): Promise<number[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll("main [data-card], main .tkRow")]
      .filter((card) => card.getClientRects().length > 0)
      .map(
        (card) =>
          card.querySelector(".disc")?.getBoundingClientRect().left ?? -1,
      ),
  );
}

describe("the card with gutter", () => {
  for (const [name, viewport] of [
    ["1440", LAPTOP],
    ["390", PHONE],
    ["320", SMALL_PHONE],
  ] as const)
    browserIt(
      `puts every card's chevron at one x on each view, at ${name}`,
      async () => {
        const server = await served("linked");
        for (const view of CARD_VIEW_IDS) {
          const { page, context } = await pageAt(
            requireBrowser(),
            server,
            viewport,
            view,
          );
          try {
            const all = page.getByRole("button", { name: /^Show all/ });
            if ((await all.count()) > 0 && (await all.first().isVisible()))
              await all.first().click();
            const lefts = await chevronLefts(page);
            expect(lefts.length).toBeGreaterThan(1);
            expect(lefts).not.toContain(-1);
            expect(new Set(lefts.map((x) => Math.round(x))).size).toBe(1);
          } finally {
            await context.close();
          }
        }
      },
      TIMEOUT,
    );

  browserIt(
    "opens on a tap on its own space, and not on a tap on its link, its Copy or its icon",
    async () => {
      const server = await served("linked");
      const { page, context } = await pageAt(
        requireBrowser(),
        server,
        PHONE,
        "needs",
      );
      try {
        const card = cardOf(page, "PR #475");
        expect(await expanded(card)).toBe("false");
        const opened = context.waitForEvent("page");
        await card.locator(".wid:not(.lk) a.tgt").tap();
        await (await opened).close();
        await card.locator(".wid:not(.lk) > .copy").tap();
        await card.locator(".wid:not(.lk) .wtrig").tap();
        await shows(page, ".pop");
        expect(await expanded(card)).toBe("false");
        await page.keyboard.press("Escape");
        await until(
          "the popover has closed",
          async () => (await page.locator(".pop").count()) === 0,
        );
        await card.scrollIntoViewIfNeeded();
        const at = await emptyPoint(card);
        await page.touchscreen.tap(at.x, at.y);
        await until(
          "the card opened",
          async () => (await expanded(card)) === "true",
        );
        expect(await card.locator(".detail").textContent()).toContain(
          "Linked work: none found.",
        );
        // A tap inside what it opened is reading, not closing.
        await card.locator(".detail .linkedDetail").tap();
        expect(await expanded(card)).toBe("true");
        const again = await emptyPoint(card);
        await page.touchscreen.tap(again.x, again.y);
        await until(
          "the card closed",
          async () => (await expanded(card)) === "false",
        );
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  browserIt(
    "stays as it is when a person scrolls over it on a phone",
    async () => {
      const server = await served("linked");
      const { page, context } = await pageAt(
        requireBrowser(),
        server,
        PHONE,
        "needs",
      );
      try {
        const card = cardOf(page, "PR #475");
        await card.scrollIntoViewIfNeeded();
        const at = await emptyPoint(card);
        const cdp = await context.newCDPSession(page);
        const touch = (
          type: "touchStart" | "touchMove" | "touchEnd",
          y: number,
        ) =>
          cdp.send("Input.dispatchTouchEvent", {
            type,
            touchPoints: type === "touchEnd" ? [] : [{ x: at.x, y }],
          });
        const before = await page.evaluate(() => window.scrollY);
        await touch("touchStart", at.y);
        for (let step = 1; step <= 6; step++)
          await touch("touchMove", at.y - step * 15);
        await touch("touchEnd", at.y - 90);
        await settled(page);
        // The gesture scrolled the page: it was a scroll, not a tap.
        expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(
          before,
        );
        expect(await expanded(card)).toBe("false");
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  browserIt(
    "stays as it is when a person selects its text, and opens by Enter and o when focused",
    async () => {
      const server = await served("linked");
      const { page, context } = await pageAt(
        requireBrowser(),
        server,
        LAPTOP,
        "needs",
      );
      try {
        await page.getByRole("button", { name: "Investigate group" }).click();
        const card = cardOf(page, "PR #479");
        const title = await card.locator(".itemTitle").evaluate((node) => {
          node.scrollIntoView({ block: "center" });
          const text = document.createRange();
          text.selectNodeContents(node);
          const { x, y, width, height } = text.getBoundingClientRect();
          return { x, y, width, height };
        });
        await page.mouse.move(title.x + 2, title.y + title.height / 2);
        await page.mouse.down();
        await page.mouse.move(title.x + title.width - 2, title.y + 4, {
          steps: 5,
        });
        await page.mouse.up();
        expect(
          await page.evaluate(() => String(window.getSelection())),
        ).not.toBe("");
        expect(await expanded(card)).toBe("false");

        // A selection made without leaving the tap's slop still holds it shut.
        await page.mouse.click(1, 1);
        await page.mouse.move(title.x + 4, title.y + title.height / 2);
        await page.mouse.down();
        await card.locator(".itemTitle").evaluate((node) => {
          window.getSelection()?.selectAllChildren(node);
        });
        await page.mouse.up();
        expect(await expanded(card)).toBe("false");

        // A double-click selects a word and leaves the card as it was, closed or open.
        const selected = () =>
          page.evaluate(() => String(window.getSelection()).trim());
        await page.mouse.click(1, 1);
        await page.mouse.dblclick(title.x + 4, title.y + title.height / 2);
        expect(await selected()).not.toBe("");
        expect(await expanded(card)).toBe("false");
        await page.mouse.click(1, 1);
        await card.focus();
        await page.keyboard.press("o");
        await until(
          "o opened the card to double-click",
          async () => (await expanded(card)) === "true",
        );
        const opened = await card.locator(".itemTitle").evaluate((node) => {
          const text = document.createRange();
          text.selectNodeContents(node);
          const { x, y, height } = text.getBoundingClientRect();
          return { x, y, height };
        });
        await page.mouse.dblclick(opened.x + 4, opened.y + opened.height / 2);
        expect(await selected()).not.toBe("");
        expect(await expanded(card)).toBe("true");
        await card.focus();
        await page.keyboard.press("Enter");
        await until(
          "Enter closed the double-clicked card",
          async () => (await expanded(card)) === "false",
        );

        await page.mouse.click(1, 1);
        await card.focus();
        await page.keyboard.press("o");
        await until(
          "o opened the card",
          async () => (await expanded(card)) === "true",
        );
        await card.focus();
        await page.keyboard.press("Enter");
        await until(
          "Enter closed the card",
          async () => (await expanded(card)) === "false",
        );
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  browserIt(
    "folds the load breakdown and the accounts list from the same gutter",
    async () => {
      const server = await served("linked");
      const { page, context } = await pageAt(
        requireBrowser(),
        server,
        PHONE,
        "running",
      );
      try {
        const accounts = page.locator(".acctList > .ghead .disc");
        expect(await accounts.getAttribute("aria-expanded")).toBe("true");
        await page.locator(".acctList > .ghead h3").tap();
        await until(
          "the accounts folded",
          async () =>
            (await page.locator(".pLine .acct:visible").count()) === 0,
        );
        const load = page.locator(".load .ghead");
        await load.tap();
        await shows(page, ".load .gpanel");
        const lefts = await page.evaluate(() =>
          [...document.querySelectorAll(".pLine .ghead .disc")].map((disc) =>
            Math.round(disc.getBoundingClientRect().left),
          ),
        );
        expect(new Set(lefts).size).toBe(1);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );
});
