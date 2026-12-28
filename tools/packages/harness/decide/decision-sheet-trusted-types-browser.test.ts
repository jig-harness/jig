/**
 * Browser checks of the decision sheet document template under a strict
 * Content Security Policy with `require-trusted-types-for 'script'`.
 *
 * Collects every `securitypolicyviolation` event, `pageerror`, and console
 * error/warning while exercising the tray, top-bar pick slots, call-index
 * pick chips, mention links, notes, checkboxes, copy preview, keyboard focus,
 * reload restoration, and clear action. Wants zero violations and zero errors.
 */

import { afterAll, describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserWindow } from "happy-dom";
import type { Browser, BrowserContext, Page } from "playwright-core";
import { renderHtml } from "../../../../packages/harness/src/skills/decide/decision-sheet/html.ts";
import {
  type Call,
  type DecisionSource,
  parseSource,
} from "../../../../packages/harness/src/skills/decide/decision-sheet/source.ts";
import { launchDecisionSheetBrowser } from "./decision-sheet-browser-helper.ts";

interface RecordedViolation {
  violatedDirective: string;
  effectiveDirective: string;
  sample: string;
}

declare const document: BrowserWindow["document"];
declare const window: BrowserWindow & {
  __ttViolations?: RecordedViolation[];
  __copiedText?: string;
};

const FIXTURES = join(import.meta.dir, "fixtures/decision-sheet");
const fixture = (name: string) =>
  JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as DecisionSource;

function pilot(): DecisionSource {
  const source = fixture("pilot.json");
  source.myRead =
    "Count the remaining mismatches first. If they are few, choose {opt:4}. If they are many, choose {opt:3}. Do not keep {opt:1} or {opt:2} as an unattended default.";
  return source;
}

function ruledPilot(): DecisionSource {
  const source = pilot();
  (source.calls[0] as Call).ruling = {
    option: "3",
    recordUrl: "https://tracker.example.com/acme/issue/ENG-210#comment-9",
    ruledAt: "2026-10-04",
  };
  return source;
}

const sevenCalls = () => fixture("multicall.json");

const CSP_HEADER = "require-trusted-types-for 'script'";
const ORIGIN = "https://sheet.example.test";
const TIMEOUT = 30_000;

let browser: Browser | undefined;
let missing = "";
try {
  browser = await launchDecisionSheetBrowser();
} catch (err) {
  missing =
    (err as Error).message.split("\n")[0] ?? "Chrome or Chromium did not start";
}
afterAll(async () => {
  await browser?.close();
});

if (!browser && process.env.JIG_REQUIRE_BROWSER === "1")
  it("a browser is available where one is required", () => {
    throw new Error(
      `these checks need Chrome or Chromium and found none (${missing}); JIG_REQUIRE_BROWSER=1 makes a missing browser fail instead of skip`,
    );
  });
else if (!browser)
  console.warn(
    `decision-sheet-trusted-types-browser: skipped, no Chrome or Chromium (${missing}). Set JIG_REQUIRE_BROWSER=1 to make this an error.`,
  );

const browserIt = browser ? it : it.skip;

async function openUnderTrustedTypes(
  name: string,
  html: string,
  viewport: { width: number; height: number } = { width: 1280, height: 900 },
): Promise<{
  page: Page;
  context: BrowserContext;
  errors: string[];
  requests: string[];
  violations: () => Promise<RecordedViolation[]>;
}> {
  const context = await (browser as Browser).newContext({ viewport });
  const page = await context.newPage();
  const errors: string[] = [];
  const requests: string[] = [];
  const url = `${ORIGIN}/${name}.html`;

  await page.addInitScript(() => {
    const collected: RecordedViolation[] = [];
    window.__ttViolations = collected;
    document.addEventListener("securitypolicyviolation", (event) => {
      const e = event as unknown as {
        violatedDirective?: string;
        effectiveDirective?: string;
        sample?: string;
      };
      collected.push({
        violatedDirective: e.violatedDirective ?? "",
        effectiveDirective: e.effectiveDirective ?? "",
        sample: e.sample ?? "",
      });
    });
  });

  page.on("console", (m) => {
    if (m.type() === "error" || m.type() === "warning") errors.push(m.text());
  });
  page.on("pageerror", (e) => errors.push(String(e)));
  page.on("request", (r) => {
    if (r.url() !== url && !/^(file|data|blob|about):/.test(r.url()))
      requests.push(r.url());
  });

  await page.route(url, (route) =>
    route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      headers: { "Content-Security-Policy": CSP_HEADER },
      body: html,
    }),
  );

  await page.goto(url);
  const violations = () => page.evaluate(() => window.__ttViolations ?? []);
  return { page, context, errors, requests, violations };
}

describe("Trusted Types CSP (require-trusted-types-for script)", () => {
  browserIt(
    "seven-call sheet runs with zero Trusted Types violations across tray, pick slots, chips, mentions, notes, copy and keyboard flow",
    async () => {
      const html = renderHtml(parseSource(sevenCalls()), "document");
      const { page, context, errors, requests, violations } =
        await openUnderTrustedTypes("seven-calls", html);
      try {
        expect(await violations()).toEqual([]);
        expect(errors).toEqual([]);

        // Initial state: tray exists, empty index slots show en-dash, bar slots hidden.
        expect(await page.locator("#tray").count()).toBe(1);
        expect(await page.locator(".bar-picks:visible").count()).toBe(1);
        expect(await page.locator("[data-pick-for]:visible").count()).toBe(0);
        expect(
          await page.locator('[data-pick-long="a"] .none').textContent(),
        ).toBe("–");

        // Pick options across two open calls and verify bar slots + index chips.
        await page.locator("#o-a-1 .pick").click();
        await page.locator("#o-c-2 .pick").click();
        expect(
          await page.locator('[data-pick-for="a"]:visible').textContent(),
        ).toBe("Your pick 1");
        expect(
          await page.locator('[data-pick-for="a"] .vh').textContent(),
        ).toBe("Your pick ");
        expect(
          await page.locator('[data-pick-long="a"] a.chip.mine').textContent(),
        ).toBe("1");
        expect(
          await page
            .locator('[data-pick-long="a"] a.chip.mine')
            .getAttribute("href"),
        ).toBe("#o-a-1");
        expect(
          await page.locator('[data-pick-long="a"]').textContent(),
        ).toContain("1 A separate shop layer");
        expect(
          await page.locator('[data-pick-long="d"] .none').textContent(),
        ).toBe("–");

        // Open tray: ruled call summary, open call buttons, mention links, pick notes, checkboxes, overall note.
        await page.locator(".bar-picks").click();
        expect(await page.locator("#tray").isVisible()).toBe(true);
        expect(await page.locator(".tray .ment a").count()).toBeGreaterThan(0);
        await page
          .locator('.tray textarea[data-note="a-1"]')
          .fill("Cheaper now.\nRevisit in Q3.");
        await page.locator('.tray input[data-s="why"]').check();
        await page.locator('.tray input[data-s="open"]').check();
        await page.locator(".tray .nt textarea").fill("Ask Product first.");

        const preview =
          (await page.locator(".tray .preview").textContent()) ?? "";
        expect(preview).toContain(
          "(a) option 1: A separate shop layer (recommended: option 2)\n    Note: Cheaper now.\n    Revisit in Q3.",
        );
        expect(preview).toContain(
          "(b) ruled 2026-10-05: option 1: Owned conflict, blocks the purge",
        );
        expect(preview).toContain("    Right when: ");
        expect(preview).toContain("Next steps:\n- ");
        expect(preview.endsWith("\n\nNote: Ask Product first.")).toBe(true);

        // Copy button runs cleanly under Trusted Types.
        await page.evaluate(() => {
          Object.defineProperty(navigator, "clipboard", {
            configurable: true,
            value: {
              writeText: (text: string) => {
                window.__copiedText = text;
                return Promise.resolve();
              },
            },
          });
        });
        await page.locator(".tray .copy").click();
        expect(await page.locator(".tray .done").textContent()).toBe("Copied");
        expect(await page.evaluate(() => window.__copiedText)).toBe(preview);

        // Keyboard focus stays on the chosen option and returns on removal and Escape.
        await page.locator('.tray .o[data-call="a"][data-opt="2"]').focus();
        await page.keyboard.press("Enter");
        expect(
          await page.evaluate(() =>
            document.activeElement?.getAttribute("data-opt"),
          ),
        ).toBe("2");
        await page.locator('.tray .rm[data-call="a"]').focus();
        await page.keyboard.press("Enter");
        expect(
          await page.evaluate(() => document.activeElement?.className),
        ).toBe("o");
        await page.keyboard.press("Escape");
        expect(await page.locator("#tray").isVisible()).toBe(false);
        expect(
          await page.evaluate(() => document.activeElement?.className),
        ).toBe("bar-picks");

        // Reload restores remaining pick (c = 2) with zero violations, and Clear resets it.
        await page.reload();
        expect(
          await page.locator('[data-pick-for="c"]:visible').textContent(),
        ).toBe("Your pick 2");
        expect(
          await page.locator('[data-pick-long="c"] a.chip.mine').textContent(),
        ).toBe("2");
        await page.locator(".bar-picks").click();
        await page.locator(".tray .clear").click();
        expect(await page.locator("[data-pick-for]:visible").count()).toBe(0);

        expect(requests).toEqual([]);
        expect(errors).toEqual([]);
        expect(await violations()).toEqual([]);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  browserIt(
    "one-call and ruled sheets run with zero Trusted Types violations at 390 px",
    async () => {
      for (const [name, source] of [
        ["pilot", pilot()],
        ["ruled-pilot", ruledPilot()],
      ] as const) {
        const html = renderHtml(parseSource(source), "document");
        const { page, context, errors, requests, violations } =
          await openUnderTrustedTypes(name, html, { width: 390, height: 844 });
        try {
          expect(await violations()).toEqual([]);
          expect(errors).toEqual([]);

          if (name === "pilot") {
            await page.locator(".mx tbody tr").nth(2).locator(".pick").click();
            expect(await page.locator(".bar-picks b").textContent()).toBe("3");
            await page.locator(".bar-picks").click();
            expect(await page.locator(".tray .preview").textContent()).toBe(
              "ENG-210: Which count wins when the supplier feed and the warehouse system disagree?\nhttps://tracker.example.com/acme/issue/ENG-210\n\nMy pick:\noption 3: Lower count wins, then review",
            );
            await page.locator(".tray .rm").click();
            expect(await page.locator(".bar-picks b").textContent()).toBe("");
          } else {
            expect(await page.locator("#tray").count()).toBe(0);
            expect(await page.locator(".bar-picks:visible").count()).toBe(0);
          }

          expect(requests).toEqual([]);
          expect(errors).toEqual([]);
          expect(await violations()).toEqual([]);
        } finally {
          await context.close();
        }
      }
    },
    TIMEOUT,
  );
});
