// Scope: the Inbox in Chromium for a person whose repositories have two owners:
// one review of each, by keyboard on a wide page and by touch on a phone, and
// the way to Work where Jig cannot tell which login is theirs.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { chromium, type Locator, type Page } from "playwright-core";
import type { ViewerRowUpdate } from "../../packages/protocol/src/contract/entry.ts";
import { launchOptions } from "./dashboard-browser-fixture.ts";
import { change, inboxPages, NOW } from "./dashboard-inbox-page.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";

const FORGE = "github.com";
const review = (
  prNumber: number,
  repoId: string,
  title: string,
  reviewer: string,
): ViewerRowUpdate => ({
  workId: `pull:${FORGE}:${repoId.length}:${prNumber}`,
  repoId,
  prNumber,
  title,
  url: `https://github.com/${repoId}/pull/${prNumber}`,
  state: "blocked",
  evidenceRevision: 1,
  updatedAtMs: NOW - 60_000,
  mergeReadiness: "blocked",
  requestedReviewers: [reviewer],
});
const HERE = "Name the owner in the export";
const THERE = "Keep the order of the list";
const rows = [
  review(1, "acme/app", HERE, "Alice"),
  review(2, "acme/app", "A review of somebody else", "alice-labs"),
  review(3, "labs/site", THERE, "alice-labs"),
  review(4, "labs/site", "A review of a stranger", "alice"),
];
const at = (id: string, ...owners: string[]) => ({ source: FORGE, id, owners });
const shown = {
  items: [],
  rows,
  capabilities: ["work.read"],
  logins: ["alice", "alice-labs"],
  reviewLogins: [at("alice", "acme"), at("alice-labs", "labs")],
};

/** The number itself. Words for a screen reader stand behind it. */
const numberIn = (count: Locator) =>
  count.evaluate((node) => node.firstChild?.textContent);

/** Moves with Tab until this has the focus, as a person without a mouse. */
async function tabTo(page: Page, target: Locator) {
  for (let presses = 0; presses < 60; presses += 1) {
    await page.keyboard.press("Tab");
    if (await target.evaluate((node) => node.matches(":focus"))) return;
  }
  throw new Error("Tab does not reach it");
}

for (const width of [390, 1280]) {
  const phone = width < 500;
  test(`a person with two owners sees one review of each at ${width}px`, async () => {
    using scratch = enrollmentScratch();
    const browser = await chromium.launch(launchOptions());
    try {
      const pages = await inboxPages(browser, scratch.directory);
      const page = await pages.open("#inbox", shown, {
        viewport: { width, height: 844 },
        isMobile: phone,
        hasTouch: phone,
      });
      const press = async (target: Locator) => {
        await target.waitFor({ timeout: 5_000 });
        if (phone) return target.tap();
        await tabTo(page, target);
        await page.keyboard.press("Enter");
      };
      const picture = async (name: string) => {
        const folder = process.env.JIG_INBOX_OWNERS_PICTURES;
        if (!folder) return;
        mkdirSync(folder, { recursive: true });
        await page.screenshot({ path: join(folder, `${name}-${width}.png`) });
      };
      const menu = page.locator(".relay-nav .count.inbox");
      const tab = page.locator(".inbox-tabs a").nth(3);
      const titles = page.locator(".inbox-merges .record-title");
      const counted = async () => [
        await numberIn(menu),
        await numberIn(tab.locator(".count")),
      ];
      expect(await page.locator(".inbox-row").count()).toBe(2);
      expect(await counted()).toEqual(["2", "2"]);
      await picture("all");

      await press(tab);
      await titles.nth(1).waitFor({ timeout: 5_000 });
      expect((await titles.allTextContents()).toSorted()).toEqual(
        [THERE, HERE].toSorted(),
      );
      expect(await counted()).toEqual(["2", "2"]);
      await picture("merges");
      await press(titles.filter({ hasText: THERE }));
      await page
        .locator(".merge-pane h2")
        .filter({ hasText: THERE })
        .waitFor({ timeout: 5_000 });
      if (phone) await press(page.getByRole("link", { name: "← Merges" }));

      // The login at the second owner is taken back while the page is open.
      await change(page, { ...shown, reviewLogins: [at("alice", "acme")] });
      const line = page.locator(".inbox-merges .merge-elsewhere").last();
      await line
        .filter({ hasText: "Jig cannot tell which login is yours" })
        .waitFor({ timeout: 5_000 });
      expect(await counted()).toEqual(["1", "1"]);
      const outside = await page
        .locator(".inbox-list")
        .evaluate((node) => node.scrollWidth - node.clientWidth);
      expect(outside).toBeLessThanOrEqual(0);
      await line.scrollIntoViewIfNeeded();
      await picture("cannot-tell");
      await press(line.getByRole("link", { name: "See them in Work" }));
      await page.waitForURL(/#work\?work=pulls$/, { timeout: 5_000 });
      expect(await numberIn(menu)).toBe("1");
    } finally {
      await browser.close();
    }
  }, 30_000);
}
