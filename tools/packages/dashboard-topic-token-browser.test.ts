// Scope: a person makes a token for an agent in Chromium, on a phone and on a
// desktop, sees it in the list and revokes it. The page is the built dashboard
// and the Hub is a whole one. The page hides the choice until an operation on
// topics exists, so the test shows it first.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Browser, chromium } from "playwright-core";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { buildPackage } from "./build-package.ts";
import { launchOptions, routeAsAlice } from "./dashboard-browser-fixture.ts";
import {
  enrollmentScratch,
  openHub,
  ORIGIN,
} from "./hub-enrollment-fixture.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import { principalOfAlice, terms } from "./hub-viewer-requests.ts";

const root = join(import.meta.dirname, "../..");
const pictures = process.env.JIG_TOKEN_PICTURES;
const WAIT_MS = 20_000;
const SIZES = [
  { name: "phone", width: 390, height: 844, phone: true },
  { name: "desktop", width: 1280, height: 900, phone: false },
] as const;

let browser: Browser;
let scratch: ReturnType<typeof enrollmentScratch>;
let hub: Awaited<ReturnType<typeof openHub>>;

beforeAll(async () => {
  await prepareProtocol();
  scratch = enrollmentScratch({ realTime: true });
  const relay = join(scratch.directory, "relay");
  mkdirSync(relay);
  const { digest } = await buildPackage(root, "packages/app", relay);
  hub = await openHub(scratch, "hub", { relay: loadRelay(relay, digest) });
  await hub.admin.allowViewer(terms);
  browser = await chromium.launch(launchOptions());
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await hub?.[Symbol.asyncDispose]();
  scratch?.[Symbol.dispose]();
});

test.each(SIZES)(
  "an agent's token is made, listed and revoked on a $name",
  async ({ name, width, height, phone }) => {
    const page = await browser.newPage({
      viewport: { width, height },
      isMobile: phone,
      hasTouch: phone,
      serviceWorkers: "block",
    });
    page.setDefaultTimeout(WAIT_MS);
    try {
      await routeAsAlice(page, hub);
      await page.goto(`${ORIGIN}/#account`, { waitUntil: "domcontentloaded" });
      const panel = page.locator(".account-panel", { hasText: "Jig tokens" });
      await panel.getByText("No active tokens.").waitFor();
      const holder = panel.getByLabel("Used by");
      const topics = panel.getByRole("checkbox");
      expect(await holder.isVisible()).toBe(false);
      expect(await topics.isVisible()).toBe(false);
      if (pictures)
        await panel.screenshot({ path: join(pictures, `${name}-now.png`) });
      await panel
        .locator(
          "label:has(option[value=agent]), label:has(option[value=agent]) + p",
        )
        .evaluateAll((fields) => {
          for (const field of fields) field.removeAttribute("hidden");
        });
      expect(await holder.inputValue()).toBe("program");
      expect(await topics.isVisible()).toBe(false);

      await panel.getByLabel("Name").fill("planning agent");
      await holder.selectOption("agent");
      expect(await topics.isChecked()).toBe(false);
      await topics.check();
      const snap = async (step: string) => {
        expect(
          await page.evaluate("document.documentElement.scrollWidth"),
        ).toBeLessThanOrEqual(width);
        if (pictures)
          await panel.screenshot({
            path: join(pictures, `${name}-${step}.png`),
          });
      };
      await snap("form");
      await panel.getByRole("button", { name: "Create token" }).click();
      await panel.getByText("Copy this token now.").waitFor();
      const row = panel.locator("li", {
        hasText: "for an agent · creates topics · 0 named topics",
      });
      await row.waitFor();
      await snap("list");

      const live = () => hub.hub.tokensOf(principalOfAlice, Date.now());
      expect(live().map(({ forAgent }) => forAgent)).toEqual([
        { createTopics: true, topics: [] },
      ]);
      await row.getByRole("button", { name: /^Revoke token/ }).click();
      await panel.getByText("No active tokens.").waitFor();
      expect(live()).toEqual([]);
    } finally {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await page.close();
    }
  },
  60_000,
);
