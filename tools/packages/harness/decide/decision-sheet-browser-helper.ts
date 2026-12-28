import { existsSync } from "node:fs";
import { type Browser, chromium } from "playwright-core";

/**
 * Launch Chrome or Chromium for decision-sheet browser tests. Prefers an
 * explicit binary or installed Google Chrome, and falls back to Playwright-
 * managed Chromium when `PLAYWRIGHT_BROWSERS_PATH` points at one.
 */
export async function launchDecisionSheetBrowser(): Promise<Browser> {
  const configured = process.env.JIG_TEST_CHROMIUM ?? process.env.JIG_CHROMIUM;
  if (configured && existsSync(configured)) {
    return chromium.launch({ executablePath: configured, headless: true });
  }
  try {
    return await chromium.launch({ channel: "chrome", headless: true });
  } catch (chromeErr) {
    if (process.env.PLAYWRIGHT_BROWSERS_PATH) {
      const bundled = chromium.executablePath();
      if (existsSync(bundled)) {
        return chromium.launch({ executablePath: bundled, headless: true });
      }
    }
    throw chromeErr;
  }
}
