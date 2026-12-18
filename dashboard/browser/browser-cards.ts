import type { Browser, Locator, Page } from "playwright-core";
import { type Served, settled, shows } from "./browser-page.ts";

/** The views that draw cards, by their address. */
export const CARD_VIEW_IDS = [
  "merge",
  "needs",
  "running",
  "queue",
  "history",
] as const;

/** A page at a size: a phone has touch and no hover. */
export async function pageAt(
  browser: Browser,
  server: Served,
  viewport: { width: number; height: number },
  view: string,
) {
  const touch = viewport.width < 900;
  const context = await browser.newContext({
    viewport,
    hasTouch: touch,
    isMobile: touch,
  });
  const page = await context.newPage();
  // The forge is not read here: a pull request's identity stands on the line alone.
  await page.route("**/pr?*", (route) => route.fulfill({ status: 503 }));
  await page.goto(`${server.url}&view=${view}`);
  await shows(page, "main [data-card], main .emptyLine, main h2");
  await settled(page);
  return { page, context };
}

/** The card whose identity names `target`. */
export function cardOf(page: Page, target: string): Locator {
  return page
    .locator("main [data-card]")
    .filter({ has: page.locator(".wid:not(.lk) .tgt", { hasText: target }) })
    .first();
}
