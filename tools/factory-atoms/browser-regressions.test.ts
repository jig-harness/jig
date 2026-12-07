import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "playwright-core";
import { buildPreviewHtml } from "./build-preview.ts";

const TIMEOUT = 60_000;

function findChromium(): string | null {
  for (const name of ["JIG_CHROMIUM", "JIG_TEST_CHROMIUM"]) {
    const value = process.env[name];
    if (value && existsSync(value)) return value;
  }
  const cache = join(homedir(), ".cache/ms-playwright");
  if (existsSync(cache)) {
    for (const dir of readdirSync(cache).sort().reverse()) {
      const candidate = join(cache, dir, "chrome-linux64/chrome");
      if (dir.startsWith("chromium-") && existsSync(candidate))
        return candidate;
    }
  }
  for (const candidate of [
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

let browser: Browser | undefined;
const executablePath = findChromium();
if (executablePath)
  browser = await chromium.launch({ executablePath, headless: true });

if (!browser && process.env.JIG_REQUIRE_BROWSER === "1") {
  throw new Error("Chromium is required for factory-atoms browser regressions");
}

const server = browser
  ? Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch: () =>
        new Response(buildPreviewHtml("luminous-studio"), {
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
    })
  : undefined;
const baseUrl = server ? `http://127.0.0.1:${server.port}/` : "";

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

const browserIt = browser ? it : it.skip;

async function openPage(
  options: { javaScriptEnabled?: boolean; width?: number } = {},
) {
  if (!browser) throw new Error("Chromium is unavailable");
  const context = await browser.newContext({
    viewport: { width: options.width ?? 1440, height: 900 },
    javaScriptEnabled: options.javaScriptEnabled ?? true,
  });
  const page = await context.newPage();
  await page.goto(baseUrl, { waitUntil: "load" });
  return { context, page };
}

async function settle(page: Page): Promise<void> {
  await page.evaluate(
    "new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))",
  );
}

async function runningAnimations(
  page: Page,
  selector?: string,
): Promise<number> {
  if (!selector) {
    return page.evaluate(
      "document.getAnimations({ subtree: true }).filter(animation => animation.playState === 'running').length",
    );
  }
  return page.evaluate(
    `document.querySelector(${JSON.stringify(selector)})?.getAnimations({ subtree: true }).filter(animation => animation.playState === 'running').length ?? 0`,
  );
}

describe("factory-atoms browser review regressions", () => {
  browserIt(
    "preserves the current step when changing semantic scale",
    async () => {
      const { context, page } = await openPage();
      try {
        await page.selectOption("[data-fav-scenario]", "S1");
        await page.click("[data-fav-step-prev]");
        await page.click('[data-fav-scale="micro"]');
        await settle(page);
        const root = page.locator("#fav-interactive-host .fav-root");
        expect(await root.getAttribute("data-step")).toBe("2");
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  browserIt(
    "clears a planned overlay when the target scale has no planned catalog entry",
    async () => {
      const { context, page } = await openPage();
      try {
        await page.selectOption("[data-fav-scenario]", "S1");
        await page.click('[data-fav-scale="macro"]');
        await page.check("[data-fav-planned-hub]");
        await page.click('[data-fav-scale="micro"]');
        await settle(page);
        const root = page.locator("#fav-interactive-host .fav-root");
        expect(await root.getAttribute("data-scale")).toBe("micro");
        expect(await root.getAttribute("data-planned-hub")).toBe("false");
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  browserIt(
    "synchronizes WAAPI motion when rest-frame changes",
    async () => {
      const { context, page } = await openPage();
      try {
        const deck = page.locator('.fav-root[data-mode="deck-step"]');
        const selector = '.fav-root[data-mode="deck-step"]';
        expect(await runningAnimations(page, selector)).toBeGreaterThan(0);
        await deck.evaluate((element) =>
          element.setAttribute("data-rest-frame", "true"),
        );
        await settle(page);
        expect(await runningAnimations(page, selector)).toBe(0);
        await deck.evaluate((element) =>
          element.setAttribute("data-rest-frame", "false"),
        );
        await settle(page);
        expect(await runningAnimations(page, selector)).toBeGreaterThan(0);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  browserIt(
    "keeps SVG text readable through horizontal inspection on narrow screens",
    async () => {
      const { context, page } = await openPage({ width: 540 });
      try {
        const measurement = (await page.evaluate(`(() => {
        let minSvg = Infinity;
        const root = document.querySelector('#fav-interactive-host .fav-root');
        const stage = root?.querySelector('.fav-stage');
        for (const el of root?.querySelectorAll('.fav-scene[data-state="active"] text') ?? []) {
          const ctm = el.getScreenCTM();
          const size = Number.parseFloat(getComputedStyle(el).fontSize);
          if (ctm) minSvg = Math.min(minSvg, size * Math.hypot(ctm.a, ctm.b));
        }
        return {
          minSvg,
          canInspect: Boolean(stage && stage.scrollWidth > stage.clientWidth && stage.tabIndex === 0),
        };
      })()`)) as { minSvg: number; canInspect: boolean };
        expect(measurement.minSvg).toBeGreaterThanOrEqual(13.99);
        expect(measurement.canInspect).toBe(true);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  browserIt(
    "keeps static content but hides inert controls without JavaScript",
    async () => {
      const { context, page } = await openPage({ javaScriptEnabled: false });
      try {
        const result = (await page.evaluate(`(() => {
        const root = document.querySelector('#fav-interactive-host .fav-root');
        const controls = root?.querySelector('.fav-controls');
        const svg = root?.querySelector('.fav-scene[data-state="active"] svg');
        return {
          controlsDisplay: controls ? getComputedStyle(controls).display : '',
          svgVisible: Boolean(svg && svg.getBoundingClientRect().width > 300),
        };
      })()`)) as { controlsDisplay: string; svgVisible: boolean };
        expect(result).toEqual({ controlsDisplay: "none", svgVisible: true });
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );
});
