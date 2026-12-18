import { describe, expect } from "bun:test";
import type { Page } from "playwright-core";
import { shows, until } from "./browser-page.ts";
import { CARD_VIEW_IDS, pageAt } from "./browser-cards.ts";
import { browserSuite, LAPTOP, TIMEOUT } from "./browser-suite.ts";

const { browserIt, requireBrowser, served } = await browserSuite();

const ALL_VIEWS = [...CARD_VIEW_IDS, "help"] as const;

/** The word with its context; a configuration key the page quotes (`issue_tracker.team`) is the setting's own name, not the word. */
const SAYS_TRACKER = /.{0,40}(?<!issue_)tracker.{0,40}/gi;

/** Every string the page shows or names a control by, on the open view. */
function renderedStrings(page: Page): Promise<string[]> {
  return page.evaluate(() => [
    // The text a person sees: no script, style or hidden element's.
    ...[...document.querySelectorAll("body *")]
      .filter(
        (element) =>
          !element.matches("script, style, template") &&
          element.getClientRects().length > 0,
      )
      .flatMap((element) =>
        [...element.childNodes].flatMap((node) =>
          node.nodeType === Node.TEXT_NODE ? (node.textContent ?? []) : [],
        ),
      ),
    ...[...document.querySelectorAll("[aria-label], [title], [placeholder]")]
      .filter((element) => element.closest("[aria-hidden='true']") === null)
      .flatMap((element) =>
        ["aria-label", "title", "placeholder"].flatMap(
          (name) => element.getAttribute(name) ?? [],
        ),
      ),
  ]);
}

describe("a need of the whole host", () => {
  browserIt(
    "draws its account as plain text, with no work identity",
    async () => {
      const server = await served("linked");
      const { page, context } = await pageAt(
        requireBrowser(),
        server,
        LAPTOP,
        "needs",
      );
      try {
        const card = page
          .locator("main [data-card]")
          .filter({ hasText: "account a" })
          .first();
        expect(await card.locator(".tgt").first().textContent()).toBe(
          "account a",
        );
        expect(await card.locator(".wtrig").count()).toBe(0);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );
});

describe("the page's words", () => {
  browserIt(
    "never say tracker on any view, its cards and folds open and an identity's popover shown",
    async () => {
      const server = await served("linked");
      for (const view of ALL_VIEWS) {
        const { page, context } = await pageAt(
          requireBrowser(),
          server,
          LAPTOP,
          view,
        );
        try {
          const closed = page.locator(
            "main .disc[aria-expanded='false']:visible",
          );
          for (let left = await closed.count(); left > 0; left--)
            await closed.first().click();
          const said = (await renderedStrings(page)).flatMap(
            (s) => s.match(SAYS_TRACKER) ?? [],
          );
          expect({ view, said }).toEqual({ view, said: [] });
          const identities = page.locator("main .wid:not(.lk) .wtrig");
          const count = await identities.count();
          for (let i = 0; i < count; i++) {
            await identities.nth(i).click();
            await shows(page, ".pop");
            const popped = (
              (await page.locator(".pop").textContent()) ?? ""
            ).match(SAYS_TRACKER);
            expect({ view, popped }).toEqual({ view, popped: null });
            await page.keyboard.press("Escape");
            // Off every identity, so the next click's scroll cannot slide another under the pointer and open its hover hint.
            await page.mouse.move(0, 0);
            await until(
              "the popover closed",
              async () => (await page.locator(".pop").count()) === 0,
            );
          }
        } finally {
          await context.close();
        }
      }
    },
    TIMEOUT * 3,
  );
});
