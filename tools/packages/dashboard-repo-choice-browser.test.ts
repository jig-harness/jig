// Scope: the choice of repositories in real Chromium against a real Hub: the
// menu on a laptop and a phone in both themes, what each list and the search
// say of the rest, a reload that shows nothing hidden even for a moment, an
// error with the menu closed and open, the keyboard alone, a right that ends,
// and a Hub without the route.
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { type Browser, chromium, type Page } from "playwright-core";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import {
  repoPartition,
  trackerPartition,
} from "../../packages/hub/src/storage/index.ts";
import { WORKING_SET_PATH } from "../../packages/protocol/src/working-set.ts";
import { buildPackage } from "./build-package.ts";
import { launchOptions, routeAsAlice } from "./dashboard-browser-fixture.ts";
import {
  enrollmentScratch,
  openHub,
  ORIGIN,
  type TestHub,
} from "./hub-enrollment-fixture.ts";
import {
  ask,
  browser as browserHeaders,
  frame,
  terms,
} from "./hub-viewer-requests.ts";
import { keep as keepReady } from "./hub-merge-fixture.ts";
import { FORGE } from "./hub-work-fixture.ts";

const ROOT = join(import.meta.dirname, "../..");
const WAIT = { timeout: 15_000 };
/** Where the pictures go, when somebody wants to look at them. */
const SHOTS = process.env.JIG_REPO_CHOICE_SHOTS;
const LAPTOP = { width: 1440, height: 900 };
const PHONE = { width: 390, height: 844 };
const SMALL_PHONE = { width: 320, height: 640 };
type Theme = "dark" | "light";

const svgUri = (bg: string, fg: string, shape: string) =>
  `data:image/svg+xml;base64,${Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect x="1" y="1" width="22" height="22" rx="6" fill="${bg}"/><path d="${shape}" fill="${fg}"/></svg>`,
    "utf8",
  ).toString("base64")}`;

const VALID_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

const BROKEN_PNG = `data:image/png;base64,${Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x10, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0xf3, 0xff, 0x61, 0x00, 0x00, 0x00, 0x04, 0x49, 0x44,
  0x41, 0x54, 0xff, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
  0x44, 0xae, 0x42, 0x60, 0x82,
]).toString("base64")}`;

const ICON_APP = svgUri("#0ea5e9", "#ffffff", "M12 5l6 13H6z");
const ICON_SITE = svgUri("#f59e0b", "#111827", "M6 7h12v3H6zm0 5h12v5H6z");
const FIVE = ["app", "billing-api", "docs", "ops", "site"].map((name, at) => ({
  repositoryId: String(2001 + at),
  repoId: `north/${name}`,
}));
const SECRET = { repositoryId: "2099", repoId: "north/vault" };
const TITLES = [
  "Update checkout status banner",
  "Add invoice retry window",
  "Describe the rollout window",
  "Tighten queue backoff",
  "Refresh release landing page",
];
const RIGHTS = [
  "work.read",
  "work.operate",
  "health.read",
  "fleet.read",
] as const;
const ICONS: Readonly<Record<string, string>> = {
  "north/app": ICON_APP,
  "north/billing-api": VALID_PNG,
  // north/docs has none, and this one can't be drawn.
  "north/ops": BROKEN_PNG,
  "north/site": ICON_SITE,
};

type Repository = (typeof FIVE)[number];
const MANY = Array.from({ length: 102 }, (_, at) => ({
  repositoryId: String(4001 + at),
  repoId: `north/part-${String(at + 1).padStart(3, "0")}`,
}));

async function openStocked(
  scratch: ReturnType<typeof enrollmentScratch>,
  relay: ReturnType<typeof loadRelay>,
  name: string,
  repositories: readonly Repository[],
  icons: Readonly<Record<string, string>> = ICONS,
) {
  const hub = await openHub(scratch, name, {
    repositories: [...repositories, SECRET],
    relay,
    repoIcons: {
      iconsFor: (shown) =>
        Object.fromEntries(
          shown.flatMap(({ repoId }) => {
            const icon = icons[repoId];
            return icon ? [[repoId, icon]] : [];
          }),
        ),
      onChange: () => () => undefined,
    },
  });
  await allow(hub, repositories);
  await hub.hub.addPartition(trackerPartition(FORGE));
  const pulls = [...repositories.slice(0, TITLES.length), SECRET];
  for (const [at, repository] of pulls.entries()) {
    await hub.hub.addPartition(repoPartition(FORGE, repository.repositoryId));
    await keepReady(hub, scratch.clock.now() - at * 1_000, {
      repository,
      prNumber: 101 + at,
      title:
        TITLES[at] && repository !== SECRET
          ? TITLES[at]
          : "Rotate the vault key",
    });
  }
  return hub;
}

const allow = (hub: TestHub, repositories: readonly Repository[]) =>
  hub.admin.allowViewer({
    ...terms,
    repositories: repositories.map(({ repoId }) => repoId),
    capabilities: RIGHTS,
  });

async function openPage(
  browser: Browser,
  hub: TestHub,
  hash: string,
  viewport = LAPTOP,
  theme: Theme = "dark",
) {
  const page = await browser.newPage({
    viewport,
    colorScheme: theme,
    serviceWorkers: "block",
  });
  const outside: string[] = [];
  page.on("request", (request) => {
    if (!/^(data|about|blob):/.test(request.url()))
      if (!request.url().startsWith(ORIGIN)) outside.push(request.url());
  });
  await routeAsAlice(page, hub);
  const go = (to: string) =>
    page.goto(`${ORIGIN}/?theme=${theme}${to}`, {
      waitUntil: "domcontentloaded",
      timeout: 20_000,
    });
  await go(hash);
  /** By how much the page is wider than its window. */
  const wider = () =>
    page.evaluate(() => {
      const { document, innerWidth } = globalThis as unknown as Window;
      return document.documentElement.scrollWidth - innerWidth;
    });
  const trigger = page.locator(".repo-picker-open");
  const shows = (text: string) =>
    page.getByText(text).filter({ visible: true }).first().waitFor(WAIT);
  return {
    page,
    go,
    trigger,
    shows,
    async hides(text: string) {
      await page
        .locator("#relay-main")
        .getByText(text)
        .first()
        .waitFor({ state: "hidden", ...WAIT });
    },
    label: (text: string) =>
      trigger.filter({ hasText: text }).waitFor({ state: "visible", ...WAIT }),
    /** Chooses these, and waits until the Hub has them all. The page saves one
     * click after the other, and a reload drops what is not saved yet. */
    async pick(...names: string[]) {
      const whole = JSON.stringify(names.map((name) => `north/${name}`).sort());
      const all = saved(page, `"repositories":${whole}`);
      await trigger.click();
      const menu = page.locator(".repo-picker-menu");
      await menu.getByRole("button", { name: "None", exact: true }).click();
      for (const name of names)
        await menu.getByRole("checkbox", { name: `north/${name}` }).check();
      await all;
    },
    wider,
    async shot(name: string) {
      expect(await wider()).toBeLessThanOrEqual(0);
      if (!SHOTS) return;
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: join(SHOTS, `${name}.png`) });
    },
    async [Symbol.asyncDispose]() {
      expect(outside).toEqual([]);
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await page.close();
    },
  };
}

/** Notes each text of the page's lists from its first moment on. */
const noteTexts = (page: Page) =>
  page.addInitScript(() => {
    const own = globalThis as unknown as Window & { seen: string[] };
    own.seen = [];
    new own.MutationObserver(() => {
      const main = own.document.querySelector("#relay-main");
      if (main?.textContent) own.seen.push(main.textContent);
    }).observe(own.document, {
      childList: true,
      subtree: true,
      characterData: true,
    } as never);
  });
const textsOf = (page: Page) =>
  page.evaluate(() => (globalThis as unknown as { seen: string[] }).seen);

test("a person keeps a choice of repositories, and the page says what it hides", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(ROOT, "packages/app", dir);
  const relay = loadRelay(dir, digest);
  await using browser = await chromium.launch(launchOptions());
  await using hub = await openStocked(scratch, relay, "five", FIVE);

  {
    await using at = await openPage(browser, hub, "#merge");
    await at.label("All 5 repos");
    await at.shows(TITLES[3] ?? "");
    await at.trigger.click();
    // A repository without a picture that can be drawn has its letter.
    const marks = at.page.locator(".repo-picker-menu svg.repo-icon");
    await marks.nth(1).waitFor(WAIT);
    expect(await marks.count()).toBe(2);
    await at.shot("01-laptop-menu-all-dark");
    await at.page.keyboard.press("Escape");
    await at.pick("app", "docs");
    await at.label("2 of 5 repos");
    await at.shows("3 repositories hidden, 3 ready to merge there.");
    await at.hides(TITLES[3] ?? "");
    await at.shot("02-laptop-menu-chosen-dark");
    await at.page.keyboard.press("Escape");
    expect(await at.page.locator(".repo-picker-menu").isVisible()).toBe(false);
    await at.shot("03-laptop-merge-dark");
    expect(await at.page.title()).toStartWith("(5) ");

    await noteTexts(at.page);
    await at.page.reload({ waitUntil: "domcontentloaded" });
    await at.shows(TITLES[0] ?? "");
    await at.label("2 of 5 repos");
    const seen = await textsOf(at.page);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.filter((text) => text.includes(TITLES[3] ?? ""))).toEqual([]);

    await at.page.keyboard.press("Control+k");
    await at.page.locator(".palette-input").fill("release");
    await at.page.locator(".palette .hidden-note").waitFor(WAIT);
    await at.page.getByText("Searching…").waitFor({ state: "hidden", ...WAIT });
    await at.shot("04-laptop-search-dark");
  }
  for (const theme of ["light", "dark"] as const) {
    await using at = await openPage(browser, hub, "#merge", PHONE, theme);
    await at.shows("3 repositories hidden");
    const showAll = await at.page
      .getByRole("button", { name: "Show all" })
      .boundingBox();
    expect(showAll?.height).toBeGreaterThanOrEqual(44);
    await at.shot(`05-phone-merge-${theme}`);
    await at.go("#work");
    await at.shows("Nothing here in the 2 repositories shown.");
    await at.shot(`15-phone-work-${theme}`);
    await at.go("#merge");
    await at.shows(TITLES[0] ?? "");
    await at.trigger.click();
    await at.shot(`06-phone-menu-${theme}`);
    await at.page.setViewportSize(SMALL_PHONE);
    expect(await at.wider()).toBeLessThanOrEqual(0);
  }
  {
    await using at = await openPage(browser, hub, "#work", LAPTOP, "light");
    await at.shows("3 repositories hidden");
    await at.shot("07-laptop-work-light");
    await at.go("#queue");
    await at.shows("3 repositories hidden");
    await at.shot("08-laptop-queue-light");
    await at.go("#merge");
    await at.pick();
    await at.page.keyboard.press("Escape");
    await at.shows("No repositories chosen.");
    await at.shot("09-laptop-nothing-chosen-light");
    await at.page.getByRole("button", { name: "Show all" }).click();
    await at.label("All 5 repos");
    await at.shows(TITLES[3] ?? "");

    await at.page.route(`**${WORKING_SET_PATH}`, (route) => route.abort());
    await at.trigger.click();
    await at.page.getByRole("checkbox", { name: "north/app" }).click();
    await at.trigger.click();
    await at.shows("Your choice may not have been saved.");
    await at.label("All 5 repos");
    await at.shot("10-laptop-not-saved-light");
  }
  {
    // As on a Hub of a release before this one.
    await using at = await openPage(browser, hub, "#account");
    await at.page.route(`**${WORKING_SET_PATH}`, (route) =>
      route.fallback({ url: `${ORIGIN}/feed/no-such-route` }),
    );
    await at.go("#merge");
    await at.page.reload({ waitUntil: "domcontentloaded" });
    await at.shows(TITLES[3] ?? "");
    await at.page.locator("select[aria-label=Repository]").waitFor(WAIT);
    expect(await at.trigger.isVisible()).toBe(false);
    await at.shot("11-laptop-older-hub-dark");
  }
  {
    await using at = await openPage(browser, hub, "#merge");
    await at.pick("app");
    await at.label("1 of 5 repos");
    await at.shows("4 repositories hidden");
    await allow(hub, FIVE.slice(1));
    await at.page.reload({ waitUntil: "domcontentloaded" });
    await at.label("0 of 4 repos");
    await at.shows("No repositories chosen.");
    const text = await at.page.locator("body").textContent();
    for (const gone of ["north/app", TITLES[0], SECRET.repoId])
      expect(text).not.toContain(gone);
  }
}, 120_000);

test("one repository has no menu, and sixty have one that finds", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(ROOT, "packages/app", dir);
  const relay = loadRelay(dir, digest);
  await using browser = await chromium.launch(launchOptions());
  {
    await using hub = await openStocked(
      scratch,
      relay,
      "one",
      FIVE.slice(0, 1),
    );
    await using at = await openPage(browser, hub, "#merge");
    await at.shows(TITLES[0] ?? "");
    expect(await at.trigger.isVisible()).toBe(false);
    await at.shot("12-laptop-one-repository-dark");
  }
  const kinds = ["ledger", "worker", "portal", "gateway", "indexer"];
  const sixty = Array.from({ length: 60 }, (_, at) => ({
    repositoryId: String(3001 + at),
    repoId: `${["north", "south", "west"][at % 3]}/${kinds[at % 5]}-${at + 1}`,
  }));
  await using hub = await openStocked(scratch, relay, "sixty", sixty);
  for (const [view, theme, name] of [
    [LAPTOP, "light", "13-laptop-sixty-light"],
    [PHONE, "dark", "14-phone-sixty-dark"],
  ] as const) {
    await using at = await openPage(browser, hub, "#merge", view, theme);
    await at.label("All 60 repos");
    await at.trigger.click();
    await at.shot(name);
    await at.page.getByPlaceholder("Find a repository").fill("ledger-11");
    const boxes = at.page.locator(".repo-picker-menu input[type=checkbox]");
    expect(await boxes.filter({ visible: true }).count()).toBe(1);
  }
}, 120_000);

/** What a person can see and press while the menu is open. */
const openMenu = (page: Page) =>
  page.evaluate(() => {
    const { document, innerHeight } = globalThis as unknown as Window;
    const menu = document.querySelector(".repo-picker-menu");
    const error = document.querySelector(".repo-picker-error");
    if (!menu || !error) throw new Error("no menu");
    const onTop = (element: typeof menu) => {
      const { x, y, width, height, top, bottom } =
        element.getBoundingClientRect();
      const hit = document.elementFromPoint(x + width / 2, y + height / 2);
      return (
        top >= 0 && bottom <= innerHeight && !!hit && element.contains(hit)
      );
    };
    const parts = [
      ...menu.querySelectorAll(":scope > :is(strong, input, button), li"),
    ];
    return {
      message: error.textContent,
      isMessageSeen: onTop(error),
      covered: parts
        .filter((part) => part.matches("strong, input, button") && !onTop(part))
        .map((part) => part.textContent || part.getAttribute("aria-label")),
      firstRow: onTop(parts.find((part) => part.matches("li")) ?? menu),
      hasFocus: menu.contains(document.activeElement),
    };
  });

/** Waits until the Hub has answered a save that names this. */
const saved = (page: Page, named: string) =>
  page.waitForResponse(
    (response) =>
      response.url().endsWith(WORKING_SET_PATH) &&
      !!response.request().postData()?.includes(named),
    WAIT,
  );

test("the open menu shows what went wrong and keeps the keyboard", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(ROOT, "packages/app", dir);
  const relay = loadRelay(dir, digest);
  await using browser = await chromium.launch(launchOptions());
  await using hub = await openStocked(scratch, relay, "many", MANY);
  const seen = {
    isMessageSeen: true,
    covered: [],
    firstRow: true,
    hasFocus: true,
  };
  for (const [device, viewport] of [
    ["phone", PHONE],
    ["laptop", LAPTOP],
  ] as const)
    for (const theme of ["light", "dark"] as const) {
      await using at = await openPage(browser, hub, "#merge", viewport, theme);
      const { page } = at;
      const { keyboard } = page;
      const menu = page.locator(".repo-picker-menu");
      const told = (text: string) =>
        page
          .locator(".repo-picker-error")
          .filter({ hasText: text })
          .waitFor(WAIT);
      const shot = (name: string) => at.shot(`${name}-${device}-${theme}`);
      await at.label("All 102 repos");
      await at.trigger.focus();
      await keyboard.press("Enter");

      // More than a person may choose by name.
      await keyboard.press("Tab");
      await keyboard.press("Tab");
      await keyboard.press("Space");
      await told("Choose up to 100 by name, or all.");
      expect(await openMenu(page)).toMatchObject(seen);
      await shot("1-too-many");

      // Each button switches itself off, and the focus stays in the menu.
      await keyboard.press("Shift+Tab");
      await keyboard.press("Enter");
      await at.label("0 of 102 repos");
      await shot("2-after-none");
      expect((await openMenu(page)).hasFocus).toBe(true);
      await keyboard.press("g");
      await keyboard.press("q");
      expect(new URL(page.url()).hash).toBe("#merge");
      await keyboard.press("Escape");
      expect(await menu.isVisible()).toBe(false);
      await keyboard.press("Enter");
      await keyboard.press("Tab");
      await keyboard.press("Enter");
      await at.label("All 102 repos");
      await shot("3-after-all");
      expect((await openMenu(page)).hasFocus).toBe(true);
      await keyboard.press("Escape");
      expect(await menu.isVisible()).toBe(false);

      // The same by mouse, then a choice by name.
      await at.pick("part-001", "part-002");
      await at.label("2 of 102 repos");
      await page.route(`**${WORKING_SET_PATH}`, (route) => route.abort());
      await menu.getByRole("checkbox", { name: "north/part-002" }).focus();
      await keyboard.press("Space");
      await told("Your choice may not have been saved.");
      await at.label("2 of 102 repos");
      expect(await openMenu(page)).toMatchObject(seen);
      await shot("4-not-saved");
      if (device === "phone") {
        await page.setViewportSize(SMALL_PHONE);
        expect(await openMenu(page)).toMatchObject(seen);
        await shot("5-not-saved-small");
        await page.setViewportSize(viewport);
      }
      await page.unroute(`**${WORKING_SET_PATH}`);

      // Another device chooses meanwhile.
      await using other = await openPage(browser, hub, "#merge");
      await other.label("2 of 102 repos");
      await other.pick("part-003");
      await keyboard.press("Space");
      await told("Your choice had changed meanwhile. Choose again.");
      await at.label("1 of 102 repos");
      expect(await openMenu(page)).toMatchObject(seen);
      await shot("6-changed-meanwhile");
      await keyboard.press("Escape");
      expect(await menu.isVisible()).toBe(false);
      await at.trigger.click();
      const everything = saved(page, '"repositories":null');
      await menu.getByRole("button", { name: "All", exact: true }).click();
      await at.label("All 102 repos");
      await everything;
    }
}, 120_000);

test("long repository counts fit at 320 pixels with the menu closed or open", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(ROOT, "packages/app", dir);
  const relay = loadRelay(dir, digest);
  await using browser = await chromium.launch(launchOptions());
  await using hub = await openStocked(scratch, relay, "narrow", MANY);
  const headers = await browserHeaders(hub);
  const widths: Record<string, number[]> = {};
  for (const [expectedRevision, count, theme] of [
    [0, 12, "light"],
    [1, 100, "dark"],
  ] as const) {
    const repositories = MANY.slice(0, count).map(({ repoId }) => repoId);
    const saved = await ask(
      hub,
      "feed",
      WORKING_SET_PATH,
      headers,
      frame("working-set", { repositories, expectedRevision }),
    );
    expect(saved.status).toBe(200);
    await using at = await openPage(browser, hub, "#merge", SMALL_PHONE, theme);
    const label = `${count} of 102 repos`;
    await at.label(label);
    // Let the browser settle on whichever fonts it can use before measuring.
    await at.page.waitForFunction(
      "document.fonts.status === 'loaded'",
      undefined,
      WAIT,
    );
    const closed = await at.wider();
    if (SHOTS) await at.shot(`320-${count}-closed-${theme}`);
    await at.trigger.click();
    await at.page.locator(".repo-picker-menu").waitFor(WAIT);
    widths[label] = [closed, await at.wider()];
    if (SHOTS) await at.shot(`320-${count}-open-${theme}`);
  }
  expect(widths).toEqual({
    "12 of 102 repos": [0, 0],
    "100 of 102 repos": [0, 0],
  });
}, 120_000);

test("a repository checkbox keeps the keyboard when its icon changes", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(ROOT, "packages/app", dir);
  const relay = loadRelay(dir, digest);
  const icons: Record<string, string> = { ...ICONS };
  await using browser = await chromium.launch(launchOptions());
  await using hub = await openStocked(
    scratch,
    relay,
    "icon-change",
    FIVE,
    icons,
  );
  await using at = await openPage(browser, hub, "#merge", PHONE, "light");
  await at.label("All 5 repos");
  await at.trigger.click();
  const { page } = at;
  const menu = page.locator(".repo-picker-menu");
  const box = page.getByRole("checkbox", { name: "north/docs" });
  const row = menu.locator("label").filter({ has: box });
  await row.locator("svg.repo-icon").waitFor(WAIT);
  await box.focus(WAIT);
  icons["north/docs"] = ICON_APP;
  await row.locator("img.repo-icon").waitFor(WAIT);
  expect(
    await box.evaluate((node) => node === node.ownerDocument.activeElement),
  ).toBe(true);
  await page.keyboard.press("g");
  await page.keyboard.press("q");
  expect(new URL(page.url()).hash).toBe("#merge");
  await at.shot("390-icon-change-light");
  await page.keyboard.press("Escape");
  expect(await menu.isVisible()).toBe(false);
  expect(
    await at.trigger.evaluate(
      (node) => node === node.ownerDocument.activeElement,
    ),
  ).toBe(true);
}, 120_000);
