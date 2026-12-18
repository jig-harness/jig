import { describe, expect } from "bun:test";
import { shortControls, shows } from "./browser-page.ts";
import { CARD_VIEW_IDS, pageAt } from "./browser-cards.ts";
import { browserSuite, PHONE, SMALL_PHONE, TIMEOUT } from "./browser-suite.ts";

const { browserIt, requireBrowser, served } = await browserSuite();

describe("on a phone", () => {
  for (const [name, viewport] of [
    ["390", PHONE],
    ["320", SMALL_PHONE],
  ] as const)
    browserIt(
      `fits with every card open and a popover shown, every target 44 px, at ${name}`,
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
              await all.first().tap();
            const closed = page.locator(
              "main .disc[aria-expanded='false']:visible",
            );
            for (let left = await closed.count(); left > 0; left--)
              await closed.first().tap();
            await page.locator("main .wid:not(.lk) .wtrig").first().tap();
            await shows(page, ".pop");
            expect(
              await page.evaluate(
                () =>
                  document.documentElement.scrollWidth -
                  document.documentElement.clientWidth,
              ),
            ).toBeLessThanOrEqual(0);
            expect({ view, short: await shortControls(page) }).toEqual({
              view,
              short: [],
            });
          } finally {
            await context.close();
          }
        }
      },
      TIMEOUT * 2,
    );
});
