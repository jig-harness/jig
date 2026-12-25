import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import {
  heartbeat,
  hello,
  ready,
  scope,
  snapshot,
} from "../../packages/app/src/__tests__/fixtures.ts";
import type { HealthCachingPayload } from "../../packages/protocol/src/cache-use.ts";
import type { HealthDeliveriesPayload } from "../../packages/protocol/src/delivered-usage.ts";
import { buildPackage } from "./build-package.ts";
import { launchOptions } from "./dashboard-browser-fixture.ts";
import { enrollmentScratch, ORIGIN } from "./hub-enrollment-fixture.ts";
import { prepareProtocol } from "./hub-server-install.ts";

const root = join(import.meta.dirname, "../..");
const sections = [
  "work",
  "inbox",
  "merge",
  "queue",
  "health",
  "account",
] as const;

const spread = { median: 1_123_456, min: 900_000, max: 2_400_000 };
const delivery = {
  deliveries: 17,
  complete: 15,
  attempts: null,
  inputTokens: null,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  outputTokens: spread,
  totalTokens: spread,
  modelCalls: { median: 40, min: 31, max: 52 },
  calledChanges: 13,
};

async function standIn(page: Page, assets: string) {
  const now = Date.now();
  const stamp = {
    ...scope,
    serverTimeMs: now,
    grantExpiresAtMs: now + 3_600_000,
  };
  const row = {
    ...ready,
    updatedAtMs: now,
    readinessExpiresAtMs: now + 600_000,
  };
  const health: HealthDeliveriesPayload = {
    ...stamp,
    days: 14,
    covers: [row.repoId],
    withheld: 0,
    beyondKept: 0,
    recent: [],
    stages: [
      { stage: "pickup", ...delivery },
      { stage: "repair", ...delivery },
      { stage: "follow-up", ...delivery },
      { stage: "all", ...delivery },
    ],
  };
  const model = {
    runs: 564,
    statedRuns: 540,
    cachedTokens: 412_000_000,
    freshTokens: 36_500_000,
    calledRuns: 520,
    calls: 2_219,
    calledFreshTokens: 36_490_000,
    watchedRuns: 230,
    losingRuns: 17,
    losses: 29,
  };
  const caching: HealthCachingPayload = {
    ...stamp,
    sinceMs: now - 7 * 86_400_000,
    withheld: false,
    modelsLeftOut: 1,
    models: [
      { ...model, provider: "anthropic", model: "claude-opus-5-6" },
      {
        ...model,
        provider: "google-antigravity",
        model: "vendor/some-model-v4.1-flash-1017",
        calledRuns: 0,
        calls: 0,
        calledFreshTokens: 0,
        watchedRuns: 0,
        losingRuns: 0,
        losses: 0,
      },
    ],
  };
  const replies: Record<string, object> = {
    "viewer.hello": {
      ...hello,
      ...stamp,
      fleetScope: "all",
      capabilities: ["work.read", "health.read", "fleet.read"],
    },
    "viewer.snapshot": { ...snapshot, ...stamp, rows: [row] },
    "viewer.changes": { ...heartbeat, ...stamp },
    "work.list": { ...stamp, items: [row], page: snapshot.page },
    "work.show": { ...stamp, row, activeAttempt: null },
    "health.deliveries": health,
    "health.caching": caching,
  };
  await page.route(`${ORIGIN}/**`, async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (request.method() === "GET") {
      const file = join(assets, path === "/" ? "relay.html" : path.slice(1));
      if (await Bun.file(file).exists()) {
        await route.fulfill({ path: file });
      } else {
        await route.fulfill({ status: 404 });
      }
      return;
    }
    const { kind, id } = request.postDataJSON() as { kind: string; id: string };
    const payload = replies[kind];
    const answerKind = kind === "viewer.changes" ? "viewer.batch" : kind;
    await route.fulfill({
      status: payload ? 200 : 404,
      json: {
        kind: payload ? answerKind : "error",
        v: 1,
        id: "reply",
        replyTo: id,
        payload: payload ?? { code: "not-found", reason: "Read unavailable" },
      },
    });
  });
}

test("all dashboard pages fit a 390 px and a 320 px phone", async () => {
  await prepareProtocol();
  using scratch = enrollmentScratch();
  const dir = join(scratch.directory, "relay");
  await buildPackage(root, "packages/app", dir);
  const browser = await chromium.launch(launchOptions());
  const measured: { section: string; width: number; pageWidth: number }[] = [];
  try {
    for (const width of [390, 320]) {
      const page = await browser.newPage({
        viewport: { width, height: 844 },
        isMobile: true,
        hasTouch: true,
        serviceWorkers: "block",
      });
      await standIn(page, dir);
      for (const section of sections) {
        await page.goto(`${ORIGIN}/#${section}`);
        await page.locator(`main[data-section="${section}"]`).waitFor();
        await page.getByText("Live", { exact: true }).waitFor();
        if (section === "health") {
          for (const [region, table] of [
            [
              "Delivered change figures",
              "Per delivered change: median (range) over those with complete counts",
            ],
            [
              "Prompt cache figures",
              "Input that the provider still held costs a fraction of new input. A run counts under the model it used most.",
            ],
          ] as const) {
            const scroller = page.getByRole("region", { name: region });
            await scroller
              .getByRole("table", { name: table })
              .waitFor({ timeout: 8_000 });
            expect(
              await scroller.evaluate((node) => {
                const documentView = node.ownerDocument.scrollingElement;
                if (!documentView)
                  throw new Error("Missing page scroll container");
                const { scrollLeft, scrollTop } = documentView;
                node.scrollLeft = node.scrollWidth;
                const last = node.querySelector(
                  "tbody tr:last-child td:last-child",
                );
                const column = last?.getBoundingClientRect();
                const clip = node.getBoundingClientRect();
                const canReadLastColumn =
                  node.scrollLeft > 0 &&
                  !!column &&
                  column.left >= clip.left - 1 &&
                  column.right <= clip.right + 1;
                const pageStayedPut =
                  documentView.scrollLeft === scrollLeft &&
                  documentView.scrollTop === scrollTop;
                node.scrollLeft = 0;
                return { canReadLastColumn, pageStayedPut };
              }),
            ).toEqual({ canReadLastColumn: true, pageStayedPut: true });
          }
        }
        await page
          .locator("body")
          .evaluate((body) => body.ownerDocument.fonts.ready);
        const pageWidth = await page
          .locator("html")
          .evaluate((html) => html.scrollWidth);
        measured.push({ section, width, pageWidth });
        const folder = process.env.JIG_PHONE_WIDTH_SCREENSHOTS;
        if (folder) {
          mkdirSync(folder, { recursive: true });
          await page.screenshot({
            path: join(folder, `${section}-${width}.png`),
            fullPage: true,
          });
        }
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
  expect(measured.filter(({ pageWidth, width }) => pageWidth > width)).toEqual(
    [],
  );
}, 45_000);
