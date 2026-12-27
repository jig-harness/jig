// Scope: Work opened on the items behind a figure of Last 24 hours, in a real
// browser against a hub: the chip counts them inside a phone's width, an item
// keeps the figure in its address, and the chip's button, the item's way back
// and the browser's back button lead where they say.
import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Page, webkit } from "playwright-core";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { buildPackage } from "./build-package.ts";
import { forwardAsAlice, launchOptions } from "./dashboard-browser-fixture.ts";
import { enrollmentScratch, ORIGIN } from "./hub-enrollment-fixture.ts";
import { terms } from "./hub-viewer-requests.ts";
import { FORGE, keepIssue, openWork } from "./hub-work-fixture.ts";
import { endAttempts } from "./hub-work-list-scale-fixture.ts";

const timeout = 20_000;
const MACHINE = "e".repeat(32);
const FIGURE = `#work?ended=${MACHINE}.failed`;
const COUNTED = "4 attempts on 2 items · Failed on a machine · last 24 hours";

async function chipFits(page: Page, width: number) {
  const chip = page.locator(".work-ended");
  await chip.getByText(COUNTED).waitFor({ timeout });
  const rect = await chip.boundingBox();
  expect(rect?.x ?? -1).toBeGreaterThanOrEqual(0);
  expect((rect?.x ?? width) + (rect?.width ?? width)).toBeLessThanOrEqual(
    width,
  );
  const button = await chip
    .getByRole("button", { name: "Show all work" })
    .boundingBox();
  const coarse = await page.evaluate(
    () =>
      (
        globalThis as unknown as {
          matchMedia(query: string): { matches: boolean };
        }
      ).matchMedia("(pointer: coarse)").matches,
  );
  expect(button?.height ?? 0).toBeGreaterThanOrEqual(coarse ? 44 : 36);
}

test("Work lists a figure's items with their count and leads back to all work", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(
    join(import.meta.dirname, "../.."),
    "packages/app",
    dir,
  );
  await using hub = await openWork(scratch, { relay: loadRelay(dir, digest) });
  await hub.admin.allowViewer({
    ...terms,
    capabilities: ["work.read", "health.read"],
    fleetScope: "all",
  });
  const titles = [
    "Write the import summary",
    "Check the status report",
  ] as const;
  for (const [index, title] of [...titles, "Prepare the next update"].entries())
    await keepIssue(
      hub,
      `issue:${FORGE}:1001:${50 + index}`,
      scratch.clock.now(),
      { title },
    );
  // Two failed attempts on each of the first two issues.
  endAttempts(hub, MACHINE, scratch.clock.now(), 50, 51, 3);

  const evidence = process.env.JIG_WORK_GROUP_EVIDENCE;
  if (evidence) await mkdir(evidence, { recursive: true });
  const webkitPath = process.env.JIG_WORK_GROUP_WEBKIT;
  const engine = webkitPath ? webkit : chromium;
  await using browser = await engine.launch(
    webkitPath
      ? { executablePath: webkitPath }
      : { ...launchOptions(), args: ["--renderer-process-limit=2"] },
  );
  for (const colorScheme of ["light", "dark"] as const)
    for (const width of [360, 1440]) {
      const phone = width === 360;
      const page = await browser.newPage({
        viewport: { width, height: phone ? 800 : 900 },
        colorScheme,
        hasTouch: phone,
        serviceWorkers: "block",
      });
      try {
        await page.route(`${ORIGIN}/**`, async (intercepted) => {
          const response = await forwardAsAlice(intercepted, hub);
          await intercepted.fulfill({
            status: response.status,
            headers: Object.fromEntries(response.headers),
            body: Buffer.from(await response.arrayBuffer()),
          });
        });
        await page.goto(`${ORIGIN}/?theme=${colorScheme}${FIGURE}`);
        await chipFits(page, width);
        expect((await page.locator("h1").first().textContent())?.trim()).toBe(
          "Work",
        );
        for (const title of titles)
          await page.getByRole("link", { name: title }).first().waitFor({
            timeout,
          });
        expect(
          await page
            .getByRole("link", { name: "Prepare the next update" })
            .count(),
        ).toBe(0);
        expect(await page.locator(".work-groups").isHidden()).toBe(true);
        if (evidence)
          await page.screenshot({
            path: join(
              evidence,
              `${engine.name()}-${phone ? "phone" : "desktop"}-${colorScheme}-items.png`,
            ),
          });
        if (!phone || colorScheme !== "light") continue;

        // An item opened from the list keeps the figure, and leads back to it.
        await page.getByRole("link", { name: titles[0] }).first().click();
        await page.waitForURL(/#work\/.+\?ended=/, { timeout });
        await page.getByRole("link", { name: "← These items" }).click();
        await page.waitForURL(
          (url) => url.hash.startsWith(FIGURE) && !url.hash.includes("/"),
          { timeout },
        );
        await chipFits(page, width);

        // The chip's button, by keyboard, leads to all work in a step the
        // back button returns from.
        const all = page.getByRole("button", { name: "Show all work" });
        await all.focus();
        await page.keyboard.press("Enter");
        await page.waitForURL((url) => !url.hash.includes("ended="), {
          timeout,
        });
        await page.locator(".work-groups").waitFor({ timeout });
        expect(await page.locator(".work-ended").isHidden()).toBe(true);
        await page.goBack();
        await page.waitForURL((url) => url.hash.includes("ended="), {
          timeout,
        });
        await chipFits(page, width);
      } finally {
        await page.close();
      }
    }
}, 120_000);
