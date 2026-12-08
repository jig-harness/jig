/**
 * Playwright Chromium verification suite for Factory Atoms Visualizer:
 * - Dual themes, semantic scales, S8 Planned toggle, and deck-step mode
 * - Computed >= 14px text floor across HTML and scaled SVG text nodes
 * - WAAPI loop seam check (`t = 0` vs `t = duration * 0.99999`, mid-cycle diff)
 * - CDP CPU throttling (`1x`, `4x`, `6x`) frame smoothness (`maxFrameMs < 500`)
 * - `@media print`, `prefers-reduced-motion: reduce`, and `javaScriptEnabled: false`
 * - Zero non-local network requests and zero console/page errors
 */
import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "playwright-core";
import { Defect } from "../../plugin/shared/errors.ts";
import { buildPreviewHtml } from "./build-preview.ts";

const VIEWPORT = { width: 1440, height: 900 };
const TIMEOUT = 60_000;

function findChromium(): string | null {
  for (const envName of ["JIG_CHROMIUM", "JIG_TEST_CHROMIUM"]) {
    const value = process.env[envName];
    if (value !== undefined && value !== "" && existsSync(value)) return value;
  }
  const cache = join(homedir(), ".cache/ms-playwright");
  if (existsSync(cache)) {
    for (const dir of readdirSync(cache).sort().reverse()) {
      const candidate = join(cache, dir, "chrome-linux64/chrome");
      if (dir.startsWith("chromium-") && existsSync(candidate))
        return candidate;
    }
  }
  for (const sysPath of [
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ]) {
    if (existsSync(sysPath)) return sysPath;
  }
  return null;
}

let browser: Browser | undefined;
let missingReason = "";
const executablePath = findChromium();
if (executablePath === null) {
  missingReason = "no Chromium in Playwright cache or system paths";
} else {
  try {
    browser = await chromium.launch({ executablePath, headless: true });
  } catch (error) {
    missingReason =
      error instanceof Error ? (error.message.split("\n")[0] ?? "") : "";
  }
}

const previewHtml = buildPreviewHtml("luminous-studio");
const server = browser
  ? Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return new Response(previewHtml, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      },
    })
  : undefined;

const baseUrl = server ? `http://127.0.0.1:${server.port}/` : "";
const origin = server ? `http://127.0.0.1:${server.port}` : "";

afterAll(async () => {
  await browser?.close();
  server?.stop(true);
});

if (!browser && process.env.JIG_REQUIRE_BROWSER === "1") {
  it("a Chromium binary is available when JIG_REQUIRE_BROWSER=1", () => {
    expect({ chromium: missingReason }).toEqual({ chromium: "found" });
  });
} else if (!browser) {
  console.warn(
    `factory-atoms browser checks: skipped (${missingReason}). Set JIG_REQUIRE_BROWSER=1 to fail closed.`,
  );
}

const browserIt = browser ? it : it.skip;

function requireBrowser(): Browser {
  if (!browser) throw new Defect("Chromium browser unavailable");
  return browser;
}

async function openWatched(
  opts: {
    reducedMotion?: "reduce" | "no-preference";
    javaScriptEnabled?: boolean;
  } = {},
) {
  const context = await requireBrowser().newContext({
    viewport: VIEWPORT,
    reducedMotion: opts.reducedMotion ?? "no-preference",
    javaScriptEnabled: opts.javaScriptEnabled ?? true,
  });
  const page = await context.newPage();
  const problems: string[] = [];
  const otherOrigins: string[] = [];
  page.on("pageerror", (err) => problems.push(`pageerror: ${err.message}`));
  page.on("console", (msg) => {
    if (msg.type() === "error") problems.push(`console: ${msg.text()}`);
  });
  page.on("request", (req) => {
    const url = req.url();
    if (!url.startsWith(origin) && !url.startsWith("data:"))
      otherOrigins.push(url);
  });
  await page.goto(baseUrl, { waitUntil: "load" });
  return { context, page, problems, otherOrigins };
}

async function settleFrames(page: Page): Promise<void> {
  await page.evaluate(
    "new Promise(r => requestAnimationFrame(() => requestAnimationFrame(() => r())))",
  );
}

const MEASURE_FONTS_JS = `(() => {
  let minHtml = Infinity, minSvg = Infinity;
  for (const el of document.querySelectorAll('.fav-root *')) {
    if (el.closest('[data-state="future"], [data-state="past"]')) continue;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden') continue;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (el instanceof SVGTextElement) {
      const ctm = el.getScreenCTM();
      const nominal = Number.parseFloat(style.fontSize);
      const eff = ctm ? nominal * Math.hypot(ctm.a, ctm.b) : nominal;
      if (eff > 0 && eff < minSvg) minSvg = eff;
    } else if (el.childNodes.length > 0 && [...el.childNodes].some(n => n.nodeType === 3 && n.textContent && n.textContent.trim())) {
      const fs = Number.parseFloat(style.fontSize);
      if (fs > 0 && fs < minHtml) minHtml = fs;
    }
  }
  return { minHtml, minSvg };
})()`;

const CHECK_WAAPI_SEAM_JS = `(() => {
  const anims = document.getAnimations({ subtree: true }).filter(a => a.playState === 'running');
  if (anims.length === 0) return null;
  const anim = anims[0];
  const initialStartTime = anim.startTime;
  const effect = anim.effect;
  const target = effect && effect.target;
  const timing = effect && effect.getComputedTiming();
  const duration = Number(timing && timing.duration || 0);
  if (!target || !(duration > 0)) return null;
  anim.pause();
  const sample = (t) => {
    anim.currentTime = t;
    const cs = getComputedStyle(target);
    return { opacity: Number.parseFloat(cs.opacity), transform: cs.transform };
  };
  const s0 = sample(0);
  const sMid = sample(duration * 0.5);
  const sEnd = sample(duration * 0.99999);
  anim.play();
  return { count: anims.length, startTime: initialStartTime, s0, sMid, sEnd };
})()`;

const MEASURE_RAF_DELTA_JS = `new Promise(resolve => {
  const times = [];
  function tick(ts) {
    times.push(ts);
    if (times.length < 8) requestAnimationFrame(tick);
    else {
      let maxDelta = 0;
      for (let i = 1; i < times.length; i++) maxDelta = Math.max(maxDelta, times[i] - times[i - 1]);
      resolve(maxDelta);
    }
  }
  requestAnimationFrame(tick);
})`;

describe("factory-atoms browser verification", () => {
  browserIt(
    "renders dual themes, semantic scales, S8 planned toggle, deck-step mode, and >=14px text floor",
    async () => {
      const { context, page, problems, otherOrigins } = await openWatched();
      try {
        await settleFrames(page);
        expect(problems).toEqual([]);
        expect(otherOrigins).toEqual([]);

        const minFonts = (await page.evaluate(MEASURE_FONTS_JS)) as {
          minHtml: number;
          minSvg: number;
        };
        expect(minFonts.minHtml).toBeGreaterThanOrEqual(14);
        expect(minFonts.minSvg).toBeGreaterThanOrEqual(13.99);

        await page.click('[data-fav-scale="micro"]');
        await settleFrames(page);
        expect(
          await page
            .locator("#fav-interactive-host .fav-root")
            .getAttribute("data-scale"),
        ).toBe("micro");

        await page.selectOption("[data-fav-scenario]", "S8");
        await settleFrames(page);
        expect(
          await page
            .locator("#fav-interactive-host .fav-root")
            .getAttribute("data-scale"),
        ).toBe("macro");
        expect(await page.locator('[data-planned-hub="true"]').count()).toBe(0);

        await page.check("[data-fav-planned-hub]");
        await settleFrames(page);
        expect(
          await page.locator('[data-planned-hub="true"]').count(),
        ).toBeGreaterThan(0);

        await page.click("[data-fav-theme-toggle]");
        await settleFrames(page);
        expect(
          await page
            .locator("#fav-interactive-host .fav-root")
            .getAttribute("data-theme"),
        ).toBe("jig-paper");

        const deckStats = (await page.evaluate(`(async () => {
          const deck = document.querySelector('.fav-root[data-mode="deck-step"]');
          if (!deck) return null;
          deck.setAttribute('data-step', '1');
          await Promise.resolve();
          return {
            buttons: deck.querySelectorAll('button').length,
            hasPlayGlyph: (deck.textContent || '').includes('\\u25b6'),
            activeStep: deck.querySelector('.fav-scene[data-state="active"]')?.getAttribute('data-step') ?? null,
          };
        })()`)) as {
          buttons: number;
          hasPlayGlyph: boolean;
          activeStep: string | null;
        } | null;
        expect(deckStats).toEqual({
          buttons: 0,
          hasPlayGlyph: false,
          activeStep: "1",
        });
        expect(problems).toEqual([]);
        expect(otherOrigins).toEqual([]);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  browserIt(
    "passes WAAPI seamless loop check (t=0 vs 0.99999T and active mid-cycle)",
    async () => {
      const { context, page, problems } = await openWatched();
      try {
        await settleFrames(page);
        const seam = (await page.evaluate(CHECK_WAAPI_SEAM_JS)) as {
          count: number;
          startTime: number | null;
          s0: { opacity: number; transform: string };
          sMid: { opacity: number; transform: string };
          sEnd: { opacity: number; transform: string };
        } | null;
        expect(seam).not.toBeNull();
        expect(seam?.count).toBeGreaterThanOrEqual(1);
        expect(seam?.startTime).toBe(0);
        expect(
          Math.abs((seam?.s0.opacity ?? 0) - (seam?.sEnd.opacity ?? 1)),
        ).toBeLessThan(0.02);
        expect(seam?.s0.transform).toBe(seam?.sEnd.transform);
        expect(seam?.sMid.opacity).not.toBeCloseTo(seam?.s0.opacity ?? 0, 1);
        expect(problems).toEqual([]);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  browserIt(
    "stays smooth under 1x, 4x, and 6x CDP CPU throttling",
    async () => {
      const { context, page, problems } = await openWatched();
      const cdp = await context.newCDPSession(page);
      try {
        for (const rate of [1, 4, 6]) {
          await cdp.send("Emulation.setCPUThrottlingRate", { rate });
          await page.click('[data-fav-scale="micro"]');
          const maxFrameMs = (await page.evaluate(
            MEASURE_RAF_DELTA_JS,
          )) as number;
          expect(maxFrameMs).toBeLessThan(500);
          await page.click('[data-fav-scale="meso"]');
          await settleFrames(page);
        }
        await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
        expect(problems).toEqual([]);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  browserIt(
    "renders static complete rest frames in print, reduced-motion, and no-JS modes",
    async () => {
      const reduced = await openWatched({ reducedMotion: "reduce" });
      try {
        await settleFrames(reduced.page);
        const reducedInfo = (await reduced.page.evaluate(`(() => {
          const rest = document.querySelector('#fav-interactive-host .fav-scene[data-rest="true"]');
          return {
            runningAnims: document.getAnimations({ subtree: true }).filter(a => a.playState === 'running').length,
            activeOpacity: rest ? Number.parseFloat(getComputedStyle(rest).opacity) : 0,
          };
        })()`)) as { runningAnims: number; activeOpacity: number };
        expect(reducedInfo).toEqual({ runningAnims: 0, activeOpacity: 1 });
        expect(reduced.problems).toEqual([]);

        await reduced.page.emulateMedia({ media: "print" });
        await settleFrames(reduced.page);
        const printInfo = (await reduced.page.evaluate(`(() => {
          const controls = document.querySelector('.fav-controls');
          const rest = document.querySelector('#fav-interactive-host .fav-scene[data-rest="true"]');
          return {
            controlsDisplay: controls ? getComputedStyle(controls).display : '',
            restDisplay: rest ? getComputedStyle(rest).display : '',
            restOpacity: rest ? Number.parseFloat(getComputedStyle(rest).opacity) : 0,
          };
        })()`)) as {
          controlsDisplay: string;
          restDisplay: string;
          restOpacity: number;
        };
        expect(printInfo).toEqual({
          controlsDisplay: "none",
          restDisplay: "block",
          restOpacity: 1,
        });
      } finally {
        await reduced.context.close();
      }

      const noJs = await openWatched({ javaScriptEnabled: false });
      try {
        const readable = (await noJs.page.evaluate(`(() => {
          const svg = document.querySelector('#fav-interactive-host .fav-scene[data-state="active"] svg.fav-svg');
          const title = document.querySelector('#fav-interactive-host .fav-title');
          const box = svg ? svg.getBoundingClientRect() : null;
          return {
            hasTitle: Boolean(title && title.textContent && title.textContent.includes('S7')),
            svgVisible: Boolean(box && box.width > 300 && box.height > 150),
          };
        })()`)) as { hasTitle: boolean; svgVisible: boolean };
        expect(readable).toEqual({ hasTitle: true, svgVisible: true });
        expect(noJs.otherOrigins).toEqual([]);
      } finally {
        await noJs.context.close();
      }
    },
    TIMEOUT,
  );
});
