// Scope: "Merge when ready" in Work's details, and the number of pull requests
// that wait for the person on every page, in Chromium against a real Hub, at
// phone and at desktop width.
import { expect, test } from "bun:test";
import { join } from "node:path";
import type { HTMLElement, Window } from "happy-dom";
import { type Browser, chromium, type Page } from "playwright-core";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { buildPackage } from "./build-package.ts";
import { launchOptions, routeAsAlice } from "./dashboard-browser-fixture.ts";
import {
  enrollmentScratch,
  openHost,
  ORIGIN,
} from "./hub-enrollment-fixture.ts";
import {
  BASE,
  DESKTOP,
  EVIDENCE,
  firstControl,
  keep,
  mergeTerms,
} from "./hub-merge-fixture.ts";
import { browser as signedIn } from "./hub-viewer-requests.ts";
import { keepPull, openWork, PULL } from "./hub-work-fixture.ts";

const WAIT = { timeout: 8_000 };
const DAY_MS = 86_400_000;

async function openHubWithPull() {
  const scratch = enrollmentScratch({ realTime: true });
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(
    join(import.meta.dirname, "../.."),
    "packages/app",
    dir,
  );
  const hub = await openWork(scratch, {
    relay: loadRelay(dir, digest),
    merge: {
      readiness: () => ({ identityReady: true }),
      isolatedHost: () => true,
    },
  });
  await openHost(scratch, hub).join();
  await hub.admin.allowViewer({
    ...mergeTerms,
    capabilities: ["work.read", "work.operate", "work.merge"],
  });
  const behind = (more: Parameters<typeof keep>[2] = {}) =>
    keep(hub, scratch.clock.now(), {
      paths: ["src/widget.ts"],
      behind: true,
      ...more,
    });
  await behind();
  const headers = { ...(await signedIn(hub)), ...DESKTOP };
  return {
    hub,
    now: scratch.clock.now,
    behind,
    wish: async () => (await firstControl(hub, headers)).wish,
    async [Symbol.asyncDispose]() {
      await hub[Symbol.asyncDispose]();
      scratch[Symbol.dispose]();
    },
  };
}

async function openPull(
  browser: Browser,
  hub: Parameters<typeof routeAsAlice>[1],
  viewport: { width: number; height: number },
) {
  const page = await browser.newPage({ viewport, serviceWorkers: "block" });
  await routeAsAlice(page, hub);
  await page.goto(`${ORIGIN}/#work/${encodeURIComponent(PULL)}`);
  await page.locator(".work-actions .hub-actions").waitFor(WAIT);
  return page;
}

const switchOf = (page: Page) =>
  page.getByRole("switch", { name: "Merge when ready", exact: true });
const isOn = (page: Page, on: boolean) =>
  page
    .locator(
      `.merge-standing:has([data-merge-status="answered"]) [role="switch"][aria-checked="${on}"]:not([aria-disabled])`,
    )
    .waitFor(WAIT);

for (const [name, viewport] of [
  ["a phone", { width: 390, height: 844 }],
  ["a desktop", { width: 1440, height: 900 }],
] as const)
  test(`Work turns Merge when ready on and off at the width of ${name}`, async () => {
    await using shown = await openHubWithPull();
    const browser = await chromium.launch(launchOptions());
    try {
      const page = await openPull(browser, shown.hub, viewport);
      await isOn(page, false);
      const standing = page.locator(".merge-standing");
      expect(await standing.textContent()).toContain(
        "Waiting for an update from the base branch.",
      );
      expect(
        await page.getByRole("button", { name: "Merge", exact: true }).count(),
      ).toBe(0);
      const summary = page.locator(".work-actions summary");
      await switchOf(page).scrollIntoViewIfNeeded();
      const at = await summary.boundingBox();
      await switchOf(page).focus();
      await page.keyboard.press("Enter");
      await isOn(page, true);
      const on = await standing.textContent();
      expect(on).toContain("Auto-merge on");
      expect(on).toContain("Switched on by alice-github until ");
      const recorded = await shown.wish();
      expect(recorded).toMatchObject({
        mode: "when-ready",
        stage: "waiting",
        askedBy: "alice-github",
        headSha: "a".repeat(40),
      });
      const left = (recorded?.endsAtMs ?? 0) - Date.now();
      expect(left).toBeGreaterThan(6.9 * DAY_MS);
      expect(left).toBeLessThanOrEqual(7 * DAY_MS);
      const isFocused = async () =>
        (await page.locator('[role="switch"]:focus').count()) === 1;
      expect(await isFocused()).toBe(true);
      expect(await summary.boundingBox()).toEqual(at);
      await switchOf(page).click();
      await isOn(page, false);
      expect(await standing.textContent()).toContain(
        "Nothing merged. You switched off this request.",
      );
      expect(await shown.wish()).toMatchObject({
        requestId: recorded?.requestId,
        stage: "ended",
        endReason: "withdrawn",
      });
      expect(await isFocused()).toBe(true);
      expect(await summary.boundingBox()).toEqual(at);
      expect(new URL(page.url()).hash).toBe(
        `#work/${encodeURIComponent(PULL)}`,
      );
      // A hold ends the switch with fewer words. The block keeps its height,
      // and its lines stay close together.
      const heading = standing.locator("> strong");
      await switchOf(page).click();
      await isOn(page, true);
      const layout = () =>
        heading.evaluate((first) => {
          const block = first.parentElement;
          const second = first.nextElementSibling;
          if (!block || !second)
            throw new Error("Missing the merge status lines");
          const text = first.ownerDocument.createRange();
          text.selectNodeContents(first);
          const bottom = text.getBoundingClientRect().bottom;
          text.selectNodeContents(second);
          return {
            height: block.getBoundingClientRect().height,
            gap: text.getBoundingClientRect().top - bottom,
          };
        });
      const before = await layout();
      await shown.behind({ hold: true });
      await switchOf(page).waitFor({ ...WAIT, state: "detached" });
      await standing.getByText("Switch ended", { exact: true }).waitFor(WAIT);
      const after = await layout();
      expect(after.height).toBeCloseTo(before.height, 0);
      expect(after.gap).toBeCloseTo(before.gap, 0);
    } finally {
      await browser.close();
    }
  }, 55_000);

test("the Hub refuses the switch for an older commit, and Work shows the new one", async () => {
  await using shown = await openHubWithPull();
  const browser = await chromium.launch(launchOptions());
  try {
    const page = await openPull(browser, shown.hub, {
      width: 1440,
      height: 900,
    });
    await isOn(page, false);
    const answers: number[] = [];
    page.on("response", (response) => {
      if (response.url().endsWith("/feed/merge/wish"))
        answers.push(response.status());
    });
    // The page has not heard of the push when the person presses.
    const held = Promise.withResolvers<void>();
    const reads = /\/feed\/(?:changes|merge\/show|work\/show)$/;
    await page.route(reads, async (route) => {
      await held.promise;
      await route.fallback();
    });
    await shown.behind({ head: "d".repeat(40) });
    await switchOf(page).click();
    const deadline = performance.now() + 8_000;
    while (!answers.length && performance.now() < deadline) await Bun.sleep(20);
    expect(answers).toEqual([409]);
    held.resolve();
    const standing = page.locator(".merge-standing");
    await standing.getByText("ddddddd").first().waitFor(WAIT);
    expect(await standing.textContent()).toContain("This request changed.");
    expect(await standing.textContent()).not.toContain("aaaaaaa");
    expect(await shown.wish()).toBeUndefined();
    // A hold takes the switch away. The focus stays with the reason.
    await isOn(page, false);
    await switchOf(page).focus();
    await shown.behind({ head: "d".repeat(40), hold: true });
    await switchOf(page).waitFor({ ...WAIT, state: "detached" });
    expect(await standing.textContent()).toContain("On hold");
    expect(await page.locator(".merge-standing:focus").count()).toBe(1);
  } finally {
    await browser.close();
  }
}, 55_000);

/** Pull requests that Jig did not open, each with a review asked of Alice. */
const REVIEWS: readonly {
  readonly conflict?: true;
  readonly check?: "pending" | "failed";
  readonly approval?: true;
  /** The Hub has no judgment of it. */
  readonly unread?: true;
}[] = [
  { conflict: true },
  { check: "pending", approval: true },
  { check: "failed", approval: true },
  { approval: true },
  { conflict: true, unread: true },
  { unread: true },
  { conflict: true, approval: true, unread: true },
];

async function keepReviews(
  hub: Awaited<ReturnType<typeof openWork>>,
  at: number,
) {
  for (const [i, one] of REVIEWS.entries()) {
    const { conflict, check, approval, unread } = one;
    const prNumber = 41 + i;
    const readiness: Parameters<typeof keepPull>[3] = {
      readiness: {
        policy: {
          revision: BASE,
          requiredChecks: [],
          reviewerApp: null,
          reviewerPattern: null,
          reviewWitness: null,
          holdLabels: ["jig:hold"],
        },
        fingerprint: EVIDENCE,
        points: [],
        checks: check
          ? [
              {
                id: "1",
                kind: "CheckRun",
                name: "test",
                app: "ci",
                required: true,
                status: check,
                startedAtMs: at,
                reviewSkipped: false,
              },
            ]
          : [],
        mergeable: conflict ? "CONFLICTING" : "MERGEABLE",
        mergeState: conflict ? "DIRTY" : "CLEAN",
        threadsComplete: true,
        reviewedHead: true,
      },
    };
    await keepPull(
      hub,
      at,
      { coverage: "complete", events: [] },
      {
        ...(unread ? {} : readiness),
        facts: {
          title: `Change ${prNumber}`,
          prNumber,
          headSha: String(prNumber).padStart(40, "0"),
          baseSha: BASE,
          isDraft: false,
          mergeableState: conflict ? "dirty" : "clean",
          unresolvedThreadCount: 0,
          pullLabels: [],
          requestedReviewers: ["alice-github"],
          approvalEvidence: {
            baseRef: "main",
            coverage: "complete",
            events: [],
            forgeDecision: approval ? "review-required" : "none",
          },
        },
      },
    );
  }
}

for (const width of [390, 1280])
  test(`every page counts the same reviews asked of the person at ${width} px`, async () => {
    await using shown = await openHubWithPull();
    await keepReviews(shown.hub, shown.now());
    const browser = await chromium.launch(launchOptions());
    try {
      const page = await browser.newPage({
        viewport: { width, height: 844 },
        serviceWorkers: "block",
      });
      await routeAsAlice(page, shown.hub);
      const live = () =>
        page
          .locator('.connection[data-phase="live"]')
          .waitFor({ ...WAIT, state: "attached" });
      const numbers = () =>
        page.evaluate(() => {
          const { document } = globalThis as unknown as Window;
          const text = (selector: string) => {
            const node = document.querySelector(selector) as HTMLElement | null;
            return node?.checkVisibility()
              ? (node.firstChild?.textContent ?? "")
              : "";
          };
          return {
            menu: text(".relay-nav .count.inbox"),
            all: text(".inbox-tabs a:nth-child(1) .count"),
            merges: text(".inbox-tabs a:nth-child(4) .count"),
            title: text(".heading-count"),
          };
        });
      const seven = String(REVIEWS.length);
      const inbox = { menu: seven, all: seven, merges: seven, title: seven };
      const inWork = { menu: seven, all: "", merges: "", title: "" };
      const visit = async (hash: string) => {
        await page.evaluate((to) => {
          (globalThis as unknown as Window).location.hash = to;
        }, hash);
        if (hash === "#inbox?tab=merges")
          await page
            .locator(".inbox-merges .record-title")
            .first()
            .waitFor(WAIT);
        // What the page reads after it is drawn must not change a number.
        await page.waitForTimeout(700);
        return await numbers();
      };
      await page.goto(`${ORIGIN}/#inbox`);
      await live();
      expect(await visit("#inbox")).toEqual(inbox);
      expect(await visit("#inbox?tab=merges")).toEqual(inbox);
      expect(
        (
          await page.locator(".inbox-merges .record-title").allTextContents()
        ).toSorted(),
      ).toEqual(REVIEWS.map((_, i) => `Change ${41 + i}`));
      expect(await visit("#inbox")).toEqual(inbox);
      expect(await visit("#work")).toEqual(inWork);
      expect(await visit("#inbox")).toEqual(inbox);
      await page.goto(`${ORIGIN}/#work`);
      await page.reload();
      await live();
      expect(await visit("#work")).toEqual(inWork);
      expect(await visit("#inbox?tab=merges")).toEqual(inbox);
    } finally {
      await browser.close();
    }
  }, 55_000);
