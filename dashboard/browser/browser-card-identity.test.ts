import { describe, expect } from "bun:test";
import { shows, until } from "./browser-page.ts";
import { CARD_VIEW_IDS, cardOf, pageAt } from "./browser-cards.ts";
import { browserSuite, LAPTOP, TIMEOUT } from "./browser-suite.ts";

const { browserIt, requireBrowser, served } = await browserSuite();

describe("the work identity and its linked work", () => {
  browserIt(
    "shows a pull request's two linked items on its face, in its popover and in the opened card",
    async () => {
      const server = await served("linked");
      const { page, context } = await pageAt(
        requireBrowser(),
        server,
        LAPTOP,
        "needs",
      );
      try {
        const card = cardOf(page, "PR #456");
        expect(
          await card.locator(".rowTop .links .tgt").allTextContents(),
        ).toEqual(["WEB-401", "WEB-405"]);
        await card.locator(".wid:not(.lk) .wtrig").click();
        await shows(page, ".pop");
        const pop = page.locator(".pop");
        expect(await pop.locator(".wLinkedList .m").allTextContents()).toEqual([
          "WEB-401",
          "WEB-405",
        ]);
        expect(await pop.textContent()).toContain("Pull request, not read yet");
        await page.keyboard.press("Escape");
        await card.locator(".disc").click();
        expect(
          await card.locator(".detail .linkedDetail .tgt").allTextContents(),
        ).toEqual(["WEB-401", "WEB-405"]);

        const three = cardOf(page, "PR #1210");
        expect(
          await three.locator(".rowTop .links .tgt").allTextContents(),
        ).toEqual(["API-50", "API-51"]);
        expect(await three.locator(".rowTop .linkMore").textContent()).toBe(
          "+1 more",
        );
        await three.locator(".disc").click();
        expect(
          await three.locator(".detail .linkedDetail .tgt").allTextContents(),
        ).toEqual(["API-50", "API-51", "API-52"]);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  browserIt(
    "shows an item's linked pull request the same way, with its tracker named",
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
        const card = cardOf(page, "API-77");
        expect(
          await card.locator(".rowTop .links .tgt").allTextContents(),
        ).toEqual(["PR #1207"]);
        await card.locator(".wid:not(.lk) .wtrig").click();
        await shows(page, ".pop");
        const pop = page.locator(".pop");
        expect(await pop.locator(".wKind").textContent()).toBe("Jira issue");
        expect(await pop.locator(".wLinkedList").textContent()).toContain(
          "PR #1207",
        );
        expect(
          await pop.getByRole("link", { name: "Open in Jira" }).count(),
        ).toBe(1);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  browserIt(
    "says none found and not known for this read apart, in the popover and the opened card",
    async () => {
      const server = await served("linked");
      const { page, context } = await pageAt(
        requireBrowser(),
        server,
        LAPTOP,
        "needs",
      );
      try {
        for (const [target, words] of [
          ["PR #475", "Linked work: none found."],
          ["PR #95", "Linked work: not known for this read."],
        ] as const) {
          const card = cardOf(page, target);
          expect(await card.locator(".rowTop .links").count()).toBe(0);
          await card.locator(".wid:not(.lk) .wtrig").click();
          await shows(page, ".pop");
          expect(await page.locator(".pop .wLinked").textContent()).toBe(words);
          await page.keyboard.press("Escape");
          await until(
            "the popover closed",
            async () => (await page.locator(".pop").count()) === 0,
          );
          await card.locator(".disc").click();
          expect(
            await card.locator(".detail .linkedDetail").textContent(),
          ).toBe(words);
        }
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  browserIt(
    "leaves no card a sentence that repeats where the identity goes",
    async () => {
      const server = await served("linked");
      for (const view of CARD_VIEW_IDS) {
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
          const text = (await page.locator("main").textContent()) ?? "";
          expect(text).not.toContain("Open the pull request");
          expect(text).not.toContain("Open in the");
        } finally {
          await context.close();
        }
      }
    },
    TIMEOUT,
  );
});
