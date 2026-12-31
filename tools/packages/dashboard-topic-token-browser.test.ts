// Scope: a person makes a token for an agent in Chromium, on a phone and on a
// desktop, sees it in the list and revokes it. The page is the built dashboard
// and the Hub is a whole one. The token then works with a topic, and once it is
// revoked it does not. The person names the topic for the next token, and it
// goes on.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { type Browser, chromium } from "playwright-core";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { memoryScratchRoot } from "../design/memory-scratch.ts";
import { buildPackage } from "./build-package.ts";
import { launchOptions, routeAsAlice } from "./dashboard-browser-fixture.ts";
import {
  enrollmentScratch,
  openHub,
  ORIGIN,
} from "./hub-enrollment-fixture.ts";
import { prepareProtocol } from "./hub-server-install.ts";
import { asked, type Lead, questions, send } from "./hub-topic-requests.ts";
import { bearer, principalOfAlice, terms } from "./hub-viewer-requests.ts";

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
  // The page gives up on a token call after two seconds. The Hub flushes to the
  // disk in this process, and one flush of a busy disk can take longer.
  scratch = enrollmentScratch({
    realTime: true,
    parent: memoryScratchRoot(),
  });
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
      const topics = panel.getByLabel("Let it create topics.");
      expect(await holder.isVisible()).toBe(true);
      expect(await holder.inputValue()).toBe("program");
      expect(await topics.isVisible()).toBe(false);

      await panel.getByLabel("Name").fill("planning agent");
      await holder.selectOption("agent");
      expect(await topics.isChecked()).toBe(false);
      await topics.check();
      const focused = () => page.evaluate("document.activeElement?.className");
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
      // What came of the button has the focus, so it is read out next.
      expect(await focused()).toBe("token-status");
      const row = panel.locator("li", {
        hasText: "for an agent · creates topics · 0 named topics",
      });
      await row.waitFor();
      await snap("list");
      // The agent now opens a topic with it.
      const token = await panel.locator(".command-text").textContent();
      const title = `Where the shelf goes on a ${name} `.padEnd(75, "w");
      const topic = (idempotencyKey: string) =>
        send<Lead>(hub, bearer(token ?? ""), "topic.write", {
          act: "create",
          title,
          idempotencyKey,
        });
      const opened = await topic(`${name}-one`);
      expect(opened.status).toBe(200);
      const { topicId, revision } = opened.payload;

      const live = () => hub.hub.tokensOf(principalOfAlice, Date.now());
      expect(live().map(({ forAgent }) => forAgent)).toEqual([
        { createTopics: true, topics: [] },
      ]);
      await row.getByRole("button", { name: /^Revoke token/ }).click();
      await panel.getByText("No active tokens.").waitFor();
      expect(live()).toEqual([]);
      expect((await topic(`${name}-two`)).status).toBe(401);
      await snap("revoked");
      // The page still shows the first token, which is not the next one.
      await panel.getByRole("button", { name: "Hide token" }).click();

      // The topic outlives that token. The person picks it by its title.
      await panel.getByLabel("Name").fill("next agent");
      await holder.selectOption("agent");
      const wanted = panel.getByLabel(title);
      expect(await wanted.isChecked()).toBe(false);
      // A long title leaves the box square.
      const box = await wanted.boundingBox();
      expect(box?.width).toBe(box?.height ?? 0);
      await wanted.check();
      // The list paints again, and the keyboard stays where it was.
      expect(await page.evaluate("document.activeElement?.dataset.focus")).toBe(
        topicId,
      );
      await snap("choose");
      await panel.getByRole("button", { name: "Create token" }).click();
      await panel.getByText("Copy this token now.").waitFor();
      await panel
        .locator("li", {
          hasText: "for an agent · creates no topics · 1 named topic ·",
        })
        .waitFor();
      await snap("next");
      const next = bearer(
        (await panel.locator(".command-text").textContent()) ?? "",
      );
      expect(
        (await send(hub, next, "topic.read", { view: "resume", topicId }))
          .payload,
      ).toMatchObject({ topicId, title, open: 0 });
      const lead = await send<Lead>(hub, next, "topic.write", {
        act: "lead",
        topicId,
        revision,
        idempotencyKey: `${name}-lead`,
      });
      expect(lead.status).toBe(200);
      expect(
        (await asked(hub, next, lead.payload, questions(1))).asked,
      ).toMatchObject([{ number: 1 }]);
      await panel.getByRole("button", { name: /^Revoke token/ }).click();
      await panel.getByText("No active tokens.").waitFor();
    } finally {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await page.close();
    }
  },
  60_000,
);
