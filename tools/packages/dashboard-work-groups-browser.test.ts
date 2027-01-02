import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Window } from "happy-dom";
import { chromium, type Browser, type Page, webkit } from "playwright-core";
import { trackerPartition } from "../../packages/hub/src/storage/records.ts";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { WORKING_SET_PATH } from "../../packages/protocol/src/working-set.ts";
import { buildPackage } from "./build-package.ts";
import {
  forwardAsAlice,
  launchOptions,
  routeAsAlice,
} from "./dashboard-browser-fixture.ts";
import { enrollmentScratch, ORIGIN } from "./hub-enrollment-fixture.ts";
import { terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  keepIssue,
  keepPull,
  openWork,
  storeRunningAttempts,
  storeWork,
} from "./hub-work-fixture.ts";

const timeout = 20_000;

async function phone(browser: Browser, colorScheme: "light" | "dark") {
  return browser.newPage({
    viewport: { width: 360, height: 800 },
    colorScheme,
    serviceWorkers: "block",
  });
}

const radio = (page: Page, name: string) => page.getByRole("radio", { name });
async function choose(page: Page, name: string) {
  const item = radio(page, name);
  await item.focus({ timeout });
  await item.press("Space", { timeout });
}

test("Work choices fit on a phone, use keyboard navigation, and follow browser history", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(
    join(import.meta.dirname, "../.."),
    "packages/app",
    dir,
  );
  await using hub = await openWork(scratch, { relay: loadRelay(dir, digest) });
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [
      { source: FORGE, id: "alice" },
      { source: FORGE, id: "person-1" },
    ],
  });
  const titles = [
    "Write the import summary",
    "Check the status report",
    "Prepare the next update",
  ] as const;
  for (const [index, title] of titles.entries()) {
    await keepIssue(
      hub,
      `issue:${FORGE}:1001:${50 + index}`,
      scratch.clock.now(),
      {
        title,
        workflowState: "in-progress",
        assignee: "alice",
      },
    );
  }
  await keepIssue(hub, `issue:${FORGE}:1001:89`, scratch.clock.now(), {
    title: "Check the queue item",
    workflowState: "queued",
    assignee: "alice",
  });
  await keepIssue(hub, `issue:${FORGE}:1001:91`, scratch.clock.now(), {
    title: "A teammate’s work",
    workflowState: "in-progress",
    assignee: "teammate",
  });
  await keepIssue(hub, `issue:${FORGE}:1001:90`, scratch.clock.now(), {
    title: "Add a keyboard shortcut",
    workflowState: "in-progress",
    state: "In Review",
    assignee: "alice",
  });
  storeRunningAttempts(
    hub,
    [50, 51, 52, 91].map((number) => `issue:${FORGE}:1001:${number}`),
    scratch.clock.now(),
  );
  storeWork(hub, (db) => {
    db.run(`WITH RECURSIVE seq(n) AS (VALUES(100) UNION ALL SELECT n+1 FROM seq WHERE n<4579)
      INSERT INTO source_item (p,item,source_kind,source_state,repo,issue_key,
        family_revision,evidence_rev,title,workflow,presence)
      SELECT 'tracker:github.com',json_array('1001',CAST(n AS TEXT)),
        'issue','open','1001',CAST(n AS TEXT),'{}',n,'Open issue '||n,'backlogged','{}'
      FROM seq`);
  });
  const requests: string[] = [];
  const route = (page: Page) =>
    page.route(`${ORIGIN}/**`, async (intercepted) => {
      if (new URL(intercepted.request().url()).pathname === "/feed/work/list") {
        const { filter } = intercepted.request().postDataJSON().payload;
        if (!filter?.includeRecentlyDone) requests.push(filter?.group ?? "all");
      }
      const response = await forwardAsAlice(intercepted, hub);
      await intercepted.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()),
      });
    });

  const screenshots = process.env.JIG_WORK_GROUP_EVIDENCE;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const webkitPath = process.env.JIG_WORK_GROUP_WEBKIT;
  const engine = webkitPath ? webkit : chromium;
  await using browser = await engine.launch(
    webkitPath
      ? { executablePath: webkitPath }
      : { ...launchOptions(), args: ["--renderer-process-limit=2"] },
  );
  for (const colorScheme of ["light", "dark"] as const) {
    for (const width of [360, 1440]) {
      const page =
        width === 360
          ? await phone(browser, colorScheme)
          : await browser.newPage({
              viewport: { width, height: 900 },
              colorScheme,
              serviceWorkers: "block",
            });
      try {
        if (width === 360 && engine === chromium) {
          const cdp = await page.context().newCDPSession(page);
          await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
        }
        await route(page);
        await page.goto(`${ORIGIN}/?theme=${colorScheme}#work`);
        const active = radio(page, "Being worked on 3");
        await active.waitFor({ timeout });
        expect(await active.isChecked()).toBe(true);
        await page
          .getByRole("link", { name: titles[0] })
          .first()
          .waitFor({ timeout });
        const rect = await page.locator(".work-groups").boundingBox();
        expect(rect?.x ?? -1).toBeGreaterThanOrEqual(0);
        expect((rect?.x ?? width) + (rect?.width ?? width)).toBeLessThanOrEqual(
          width,
        );
        expect(requests).toEqual(["active"]);
        if (screenshots) {
          await page.screenshot({
            path: join(
              screenshots,
              `${width === 360 ? "phone" : "desktop"}-${colorScheme}.png`,
            ),
          });
        }
        if (width !== 360 || colorScheme !== "light") continue;
        await active.focus();
        await page.keyboard.press("ArrowRight");
        const pulls = radio(page, "Pull requests 1");
        await page.waitForURL(/work=pulls/, { timeout });
        expect(await pulls.isChecked()).toBe(true);
        await page.goBack();
        await page.waitForURL(/work=active/, { timeout });
        await active.waitFor({ timeout });
        expect(await active.isChecked()).toBe(true);
        const queue = radio(page, "Queue 1");
        await choose(page, "Queue 1");
        await page.waitForURL(/work=queue/, { timeout });
        const outside = page.getByRole("button", {
          name: "In progress outside Jig (1)",
        });
        await outside.waitFor({ timeout });
        expect(requests).not.toContain("outside");
        if (screenshots)
          await page.screenshot({ path: join(screenshots, "queue.png") });
        await outside.click();
        await page.waitForURL(/work=outside/, { timeout });
        await page
          .getByText("In Review", { exact: true })
          .first()
          .waitFor({ timeout });
        if (screenshots)
          await page.screenshot({ path: join(screenshots, "outside.png") });
        await page
          .getByRole("link", { name: "Add a keyboard shortcut" })
          .first()
          .click();
        await page.waitForURL(/#work\/.+\?work=outside$/, { timeout: 3_000 });
        await page
          .getByRole("link", { name: "← In progress outside Jig" })
          .click();
        await page.waitForURL(/#work\?work=outside$/, { timeout });
        await page.getByRole("button", { name: "Back to Queue" }).click();
        await page.waitForURL(/work=queue/, { timeout });
        await choose(page, "Being worked on 3");
        const search = page.getByRole("searchbox", { name: "Find work" });
        await search.fill("keyboard shortcut");
        const match = page.getByRole("button", {
          name: "In progress outside Jig (1)",
        });
        await match.waitFor({ timeout });
        await match.click();
        await page
          .getByRole("link", { name: "Add a keyboard shortcut" })
          .first()
          .waitFor({ timeout });
        expect(
          new URLSearchParams(new URL(page.url()).hash.split("?")[1]).get(
            "work",
          ),
        ).toBe("outside");
        await search.fill("");
        await page.getByRole("button", { name: "Back to Queue" }).click();
        await choose(page, "Being worked on 3");
        const scope = page.getByRole("combobox", { name: "Whose work" });
        await scope.selectOption("Everyone");
        await page
          .getByRole("link", { name: "A teammate’s work" })
          .first()
          .waitFor({ timeout });
        await scope.selectOption("Mine");
        await queue.focus();
        await page.keyboard.press("Space");
        await page.waitForURL(/work=queue/, { timeout });
        await page
          .getByRole("link", { name: "Check the queue item" })
          .first()
          .waitFor({ timeout });
        await page.goto(`${ORIGIN}/#work`);
        await page.waitForURL(/work=queue/, { timeout });
        await queue.waitFor({ timeout });
        expect(await queue.isChecked()).toBe(true);
        await page
          .getByRole("button", { name: "In progress outside Jig (1)" })
          .click();
        await page
          .getByText("In Review", { exact: true })
          .first()
          .waitFor({ timeout });
        await keepPull(hub, scratch.clock.now(), undefined, {
          facts: { prNumber: 10, author: "teammate", mergeableState: "dirty" },
          closes: [`issue:${FORGE}:1001:90`],
        });
        await page
          .getByText("No work in progress outside Jig.")
          .waitFor({ timeout });
      } finally {
        await page.unrouteAll({ behavior: "ignoreErrors" });
        await page.close();
        requests.length = 0;
      }
    }
  }
}, 120_000);

for (const [source, initial, changed] of [
  [
    "linear-work",
    { assigneeId: "linear-mine" },
    { assigneeId: "linear-other" },
  ],
  [
    FORGE,
    { assignees: ["shown", "alice"] as string[] },
    { assignees: ["shown", "other"] as string[] },
  ],
] as const) {
  test(`reassignment refreshes Mine when the displayed assignee stays the same (${source})`, async () => {
    using scratch = enrollmentScratch({ realTime: true });
    const dir = join(scratch.directory, "relay");
    const { digest } = await buildPackage(
      join(import.meta.dirname, "../.."),
      "packages/app",
      dir,
    );
    await using hub = await openWork(scratch, {
      relay: loadRelay(dir, digest),
    });
    await hub.hub.addPartition(trackerPartition(source));
    await hub.admin.allowViewer({
      ...terms,
      workIdentities: [
        { source, id: source === FORGE ? "alice" : "linear-mine" },
      ],
    });
    const now = scratch.clock.now();
    const workId = `issue:${source}:1001:88`;
    const title = "Reassigned issue";
    const facts = {
      sourceInstanceId: source,
      title,
      assignee: "shown",
      workflowState: "in-progress" as const,
    };
    await keepIssue(hub, workId, now, { ...facts, ...initial });
    await using browser = await chromium.launch(launchOptions());
    const page = await phone(browser, "light");
    await page.route(`${ORIGIN}/**`, async (route) => {
      const response = await forwardAsAlice(route, hub);
      await route.fulfill({
        status: response.status,
        headers: Object.fromEntries(response.headers),
        body: Buffer.from(await response.arrayBuffer()),
      });
    });
    await page.goto(`${ORIGIN}/#work`);
    await choose(page, "Queue 0");
    await page
      .getByRole("button", { name: "In progress outside Jig (1)" })
      .click({ timeout });
    const row = page.getByRole("link", { name: title }).first();
    await row.waitFor({ timeout });
    await keepIssue(hub, workId, now + 100, { ...facts, ...changed });
    await row.waitFor({ state: "hidden", timeout });
  }, 60_000);
}

test("Work filters follow the viewport when the page returns", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(
    join(import.meta.dirname, "../.."),
    "packages/app",
    dir,
  );
  await using hub = await openWork(scratch, { relay: loadRelay(dir, digest) });
  await using browser = await chromium.launch(launchOptions());
  const page = await browser.newPage({
    viewport: { width: 900, height: 800 },
    serviceWorkers: "block",
  });
  await routeAsAlice(page, hub);
  await page.goto(`${ORIGIN}/#work`);
  await page.getByText("Live", { exact: true }).waitFor({ timeout });
  const sortOrder = 'select[aria-label="Sort order"]';
  const desktopOrder = page.locator(`.work-query-bar ${sortOrder}`);
  const phoneOrder = page.locator(`.work-query-form .facets ${sortOrder}`);
  const original = await desktopOrder.elementHandle({ timeout });

  for (const events of [
    ["pagehide", "pageshow"],
    ["freeze", "resume"],
  ] as const) {
    await page.evaluate(([leave, back]) => {
      const window = globalThis as unknown as Window;
      const target = leave === "pagehide" ? window : window.document;
      target.dispatchEvent(new window.Event(leave));
      target.dispatchEvent(new window.Event(back));
    }, events);
    await page.setViewportSize({ width: 760, height: 800 });
    await phoneOrder.waitFor({ state: "attached", timeout });
    expect(await original.evaluate((el) => !!el.closest(".facets"))).toBe(true);
    await page.setViewportSize({ width: 761, height: 800 });
    await desktopOrder.waitFor({ timeout });
  }

  await page
    .getByRole("link", { name: "Merge", exact: true })
    .click({ timeout });
  await desktopOrder.waitFor({ state: "detached", timeout });
  await page
    .getByRole("link", { name: "Work", exact: true })
    .click({ timeout });
  await desktopOrder.waitFor({ timeout });
  await page.setViewportSize({ width: 760, height: 800 });
  await phoneOrder.waitFor({ state: "attached", timeout });
  expect(
    await original.evaluate((el) => [
      el.isConnected,
      !!el.closest(".work-query-bar"),
    ]),
  ).toEqual([false, true]);
}, 60_000);

test("phone Work filters share a row with full-size touch targets", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(
    join(import.meta.dirname, "../.."),
    "packages/app",
    dir,
  );
  await using hub = await openWork(scratch, { relay: loadRelay(dir, digest) });
  const longRepo =
    "example/aussergewoehnlich-lange-repositorybezeichnung-fuer-die-arbeitsplanung";
  await hub.admin.allowViewer({
    ...terms,
    repositories: [...terms.repositories, longRepo],
    workIdentities: [{ source: FORGE, id: "alice" }],
  });
  const workId = `issue:${FORGE}:1001:90`;
  await keepIssue(hub, workId, scratch.clock.now(), {
    title: "Work to review",
    assignee: "alice",
  });
  storeRunningAttempts(hub, [workId], scratch.clock.now());
  const webkitPath = process.env.JIG_WORK_GROUP_WEBKIT;
  await using browser = webkitPath
    ? await webkit.launch({ executablePath: webkitPath })
    : await chromium.launch({
        ...launchOptions(),
        args: ["--renderer-process-limit=1"],
      });
  const page = await phone(browser, "light");
  if (!webkitPath) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 4 });
  }
  await routeAsAlice(page, hub);
  // A Hub that keeps no choice of repositories leaves its menu in this row.
  await page.route(`**${WORKING_SET_PATH}`, (route) =>
    route.fallback({ url: `${ORIGIN}/feed/no-such-route` }),
  );
  await page.goto(`${ORIGIN}/#work`);
  await radio(page, "Being worked on 1").waitFor({ timeout });
  const first = page.locator(".work-row").first();
  await first.waitFor({ timeout });
  const scope = page.getByRole("combobox", { name: "Whose work" });
  const repo = page.getByRole("combobox", { name: "Repository", exact: true });
  const screenshots = process.env.JIG_MOBILE_FILTER_EVIDENCE;
  if (screenshots) await mkdir(screenshots, { recursive: true });
  const desktopFaults = await checkDesktopSearch(
    page,
    screenshots,
    webkitPath ? "webkit" : "chromium",
  );
  await page.setViewportSize({ width: 360, height: 800 });
  const faults: string[] = [];
  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 850 });
    const mine = await scope.boundingBox();
    const repository = await repo.boundingBox();
    if (!mine || !repository) throw new Error("Missing Work filters");
    if (Math.abs(mine.y - repository.y) > 1)
      faults.push(`${width} px: scope and repository are on separate rows`);
    if (
      mine.width < 44 ||
      mine.height < 44 ||
      repository.width < 44 ||
      repository.height < 44
    )
      faults.push(
        `${width} px: scope ${mine.width}×${mine.height}px, repository ${repository.width}×${repository.height}px`,
      );
    if (width === 390) {
      await checkFirstRowPosition(page, 174);
      console.log(
        `390 px first Work row top: ${(await first.boundingBox())?.y}`,
      );
    }
    if (screenshots)
      await filterPictures(
        page,
        screenshots,
        webkitPath ? "webkit" : "chromium",
        String(width),
      );
  }
  // Exercise the native-select fallback even in engines with customizable selects.
  await page.evaluate(() => {
    const { document } = globalThis as unknown as Window;
    for (const sheet of document.styleSheets)
      for (let i = sheet.cssRules.length - 1; i >= 0; i--)
        if (
          sheet.cssRules[i]?.cssText.startsWith(
            "@supports (appearance: base-select)",
          )
        )
          sheet.deleteRule(i);
  });
  const fallback = await scope.boundingBox();
  if (!fallback || fallback.height < 44)
    faults.push(`Native fallback scope height: ${fallback?.height}px`);
  expect([...desktopFaults, ...faults]).toEqual([]);

  const search = page.getByRole("searchbox", { name: "Find work" });
  const filters = page.getByRole("button", { name: "Filters" });
  const order = page.getByRole("combobox", { name: "Sort order" });
  await search.focus();
  for (const control of [filters, scope, repo]) {
    await page.keyboard.press("Tab");
    expect(await control.evaluate((element) => element.matches(":focus"))).toBe(
      true,
    );
  }
  expect(await order.isVisible()).toBe(false);
  await filters.click();
  expect(await order.isVisible()).toBe(true);
  await order.selectOption("2");
  await filters.click();
  // The closed bar shows that the hidden order is not the usual one.
  const badge = filters.locator(".facet-count");
  expect(await badge.textContent()).toBe("1");
  await page.setViewportSize({ width: 1440, height: 900 });
  expect(await order.isVisible()).toBe(true);
  expect(await order.inputValue()).toBe("2");
  expect(await badge.textContent()).toBe("");
  await page.setViewportSize({ width: 390, height: 850 });
  await page.waitForFunction(
    () =>
      (globalThis as unknown as Window).document.querySelector(".facet-count")
        ?.textContent === "1",
    undefined,
    { timeout },
  );
  await checkPhoneSearch(page, screenshots, webkitPath ? "webkit" : "chromium");
  await repo.selectOption(longRepo);
  await page.evaluate(() => {
    const { document } = globalThis as unknown as Window;
    document.documentElement.style.fontSize = "200%";
  });
  const value = page
    .getByText(longRepo, { exact: true })
    .filter({ visible: true });
  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await value.evaluate(
        (element) => element.scrollWidth <= element.clientWidth,
      ),
    ).toBe(true);
    const mine = await scope.boundingBox();
    const repository = await repo.boundingBox();
    if (!mine || !repository) throw new Error("Missing enlarged Work filters");
    expect(Math.abs(mine.y - repository.y)).toBeLessThan(1);
    expect(repository.x + repository.width).toBeLessThanOrEqual(width);
    expect(mine.width).toBeGreaterThanOrEqual(44);
    expect(mine.height).toBeGreaterThanOrEqual(44);
    expect(repository.width).toBeGreaterThanOrEqual(44);
    expect(repository.height).toBeGreaterThanOrEqual(44);
    if (screenshots)
      await filterPictures(
        page,
        screenshots,
        webkitPath ? "webkit" : "chromium",
        `${width}-long-200`,
      );
  }
  // Whose work breaks only between words, even at 320 px with 200% text.
  await page.setViewportSize({ width: 320, height: 900 });
  const scopeValue = page.locator(".work-filter-scope .work-filter-value");
  for (const choice of ["Everyone", "Mine"]) {
    await scope.selectOption(choice);
    expect(await scopeValue.textContent()).toBe(choice);
    expect(await scopeValue.evaluate(lineCount)).toBe(1);
    const mine = await scope.boundingBox();
    const repository = await repo.boundingBox();
    if (!mine || !repository) throw new Error("Missing enlarged Work filters");
    expect(mine.x + mine.width).toBeLessThanOrEqual(repository.x);
    expect(repository.x + repository.width).toBeLessThanOrEqual(320);
  }
  // The desktop row still fits beside a long repository at 200% text.
  for (const width of [761, 800, 1024]) {
    await page.setViewportSize({ width, height: 900 });
    const fit = await page.evaluate((right) => {
      const { document } = globalThis as unknown as Window;
      const controls = [
        ...document.querySelectorAll(
          ".work-query-bar :is(.work-search, select, .filter-toggle)",
        ),
      ].map((element) => element.getBoundingClientRect());
      return {
        scrolls: document.documentElement.scrollWidth > right,
        cut: controls.filter((box) => box.right > right + 0.5).length,
        rows: new Set(controls.map((box) => Math.round(box.top))).size,
      };
    }, width);
    expect({ width, ...fit }).toEqual({
      width,
      scrolls: false,
      cut: 0,
      rows: 1,
    });
  }
  const breakpointFaults = await filterFocusAcrossBreakpoint(page);
  await hub.admin.allowViewer(terms);
  await page.reload();
  const note = page.getByText(/^No accounts are linked/);
  await note.waitFor({ timeout });
  expect(await scope.isDisabled()).toBe(true);
  const opacity = await scope.evaluate(
    (element) =>
      (globalThis as unknown as Window).getComputedStyle(element).opacity,
  );
  if (opacity !== "0")
    breakpointFaults.push(
      "The disabled native menu overlaps its selected label",
    );
  const disabledMenu = await scope.boundingBox();
  if (!disabledMenu) throw new Error("Missing disabled Work scope");
  expect((await note.boundingBox())?.y).toBeGreaterThanOrEqual(
    disabledMenu.y + disabledMenu.height,
  );
  expect(await scopeValue.textContent()).toBe("Everyone");
  if (screenshots)
    await filterPictures(
      page,
      screenshots,
      webkitPath ? "webkit" : "chromium",
      "390-unlinked",
    );
  expect(breakpointFaults).toEqual([]);
}, 75_000);

async function checkDesktopSearch(
  page: Page,
  screenshots: string | undefined,
  engine: string,
) {
  const search = page.getByRole("searchbox", { name: "Find work" });
  const neighbors = [
    page.getByRole("combobox", { name: "Whose work" }),
    page.getByRole("combobox", { name: "Repository", exact: true }),
    page.getByRole("combobox", { name: "Sort order" }),
    page.getByRole("button", { name: "Filters" }),
  ];
  const faults: string[] = [];
  for (const width of [768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await neighbors[2]?.waitFor({ timeout });
    const closed = await search.boundingBox();
    const before = await Promise.all(
      neighbors.map((item) => item.boundingBox()),
    );
    if (!closed || before.some((box) => !box || Math.abs(box.y - closed.y) > 2))
      faults.push(`${width} px: the filters are on separate rows`);
    if (width === 1024) {
      await checkFirstRowPosition(page, 156);
      console.log(
        `1024 px first Work row top: ${(await page.locator(".work-row").first().boundingBox())?.y}`,
      );
      if (screenshots)
        await filterPictures(page, screenshots, engine, "1024-closed");
    }
    await search.focus();
    const opened = await search.boundingBox();
    if (!closed || !opened || opened.width < closed.width + 40)
      faults.push(`${width} px: search does not expand over the row`);
    const after = await Promise.all(
      neighbors.map((item) => item.boundingBox()),
    );
    expect(after).toEqual(before);
    if (opened && closed && opened.width > closed.width + 40 && before[0]) {
      const { x, y } = before[0];
      expect(
        await search.evaluate(
          (input, point) => {
            return input
              .closest(".query-find")
              ?.contains(
                input.ownerDocument.elementFromPoint(point.x + 5, point.y + 10),
              );
          },
          { x, y },
        ),
      ).toBe(true);
    }
    if (width === 1024 && screenshots)
      await filterPictures(page, screenshots, engine, "1024-open");
    await search.press("Escape");
    expect(
      await Promise.all(neighbors.map((item) => item.boundingBox())),
    ).toEqual(before);
    for (const neighbor of neighbors) {
      await page.keyboard.press("Tab");
      if (!(await neighbor.evaluate((element) => element.matches(":focus"))))
        faults.push(
          `${width} px: keyboard focus differs from the filter order`,
        );
    }
  }
  await search.fill("Work to review");
  await search.press("Tab");
  await neighbors[0]?.focus();
  const clear = page.getByRole("button", { name: "Clear search" });
  if (
    !(await clear.isVisible()) ||
    !(await page.locator(".work-search-value").isVisible())
  )
    faults.push("The closed search does not show its text and clear action");
  if (screenshots)
    await filterPictures(page, screenshots, engine, "1440-active");
  if (await clear.isVisible()) {
    expect(await page.locator(".work-search-value").textContent()).toBe(
      "Work to review",
    );
    expect((await clear.boundingBox())?.width).toBeGreaterThanOrEqual(44);
    await clear.click();
    expect(await search.inputValue()).toBe("");
  } else {
    await search.fill("");
  }
  await search.press("Escape");
  return faults;
}

async function checkFirstRowPosition(page: Page, maxOffset: number) {
  const bar = await page.locator(".query-bar").boundingBox();
  const row = await page.locator(".work-row").first().boundingBox();
  if (!bar || !row) throw new Error("Missing the Work bar or first row");
  // Allow font metric differences without allowing another filter row.
  expect(row.y - bar.y).toBeLessThanOrEqual(maxOffset);
}

async function checkPhoneSearch(
  page: Page,
  screenshots: string | undefined,
  engine: string,
) {
  const search = page.getByRole("searchbox", { name: "Find work" });
  const field = page.locator(".work-search-field");
  const filters = page.getByRole("button", { name: "Filters" });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const button = await filters.boundingBox();
  const closed = await field.boundingBox();
  await search.focus();
  const open = await field.boundingBox();
  expect(open?.width).toBeGreaterThan(closed?.width ?? 0);
  expect(open?.height).toBeGreaterThanOrEqual(44);
  expect(await filters.boundingBox()).toEqual(button);
  if (screenshots) await filterPictures(page, screenshots, engine, "390-open");
  await search.fill("Work to review");
  await search.press("Escape");
  expect(await search.inputValue()).toBe("Work to review");
  expect(await field.boundingBox()).toEqual(closed);
  expect(await filters.boundingBox()).toEqual(button);
  expect(
    await search.evaluate((el) => {
      const style = (globalThis as unknown as Window).getComputedStyle(el);
      return el.matches(":focus") && style.caretColor !== "rgba(0, 0, 0, 0)";
    }),
  ).toBe(true);
  await filters.focus();
  expect(await page.locator(".work-search-value").isVisible()).toBe(true);
  if (screenshots)
    await filterPictures(page, screenshots, engine, "390-active");
  const clear = page.getByRole("button", { name: "Clear search" });
  expect((await clear.boundingBox())?.height).toBeGreaterThanOrEqual(44);
  await clear.click();
  await search.press("Escape");
}

async function filterFocusAcrossBreakpoint(page: Page) {
  const faults: string[] = [];
  const panelOrder = page.locator(".facets select[aria-label='Sort order']");
  const resize = async (width: 390 | 1440) => {
    await page.setViewportSize({ width, height: 900 });
    await panelOrder.waitFor({
      state: width === 390 ? "attached" : "detached",
      timeout,
    });
  };
  for (const [name, width] of [
    ["Whose work", 1440],
    ["Repository", 390],
    ["Sort order", 390],
  ] as const) {
    if (name === "Sort order") await resize(1440);
    const control = page.getByRole("combobox", { name, exact: true });
    await control.focus({ timeout });
    await resize(width);
    if (!(await control.evaluate((element) => element.matches(":focus"))))
      faults.push(`${name} lost focus across the phone breakpoint`);
  }
  return faults;
}

async function filterPictures(
  page: Page,
  folder: string,
  engine: string,
  name: string,
) {
  for (const theme of ["light", "dark"]) {
    await page.evaluate((color) => {
      const { document } = globalThis as unknown as Window;
      document.documentElement.dataset.theme = color;
    }, theme);
    // The menus fade to the new theme; take the picture at the fade's end.
    await page.screenshot({
      path: join(folder, `${engine}-${name}-${theme}.png`),
      animations: "disabled",
    });
  }
}

/** The lines a wrapped label takes, counted by their distinct tops. */
function lineCount(element: unknown): number {
  const { document } = globalThis as unknown as Window;
  const range = document.createRange();
  range.selectNodeContents(element as never);
  return new Set(
    Array.from(range.getClientRects(), ({ top }) => Math.round(top)),
  ).size;
}

test("a reconnect takes no key from the Work choices and hides the work meanwhile", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(
    join(import.meta.dirname, "../.."),
    "packages/app",
    dir,
  );
  await using hub = await openWork(scratch, { relay: loadRelay(dir, digest) });
  await hub.admin.allowViewer({
    ...terms,
    workIdentities: [{ source: FORGE, id: "alice" }],
  });
  const workId = `issue:${FORGE}:1001:90`;
  await keepIssue(hub, workId, scratch.clock.now(), {
    title: "Write the import summary",
    assignee: "alice",
    workflowState: "in-progress",
  });
  storeRunningAttempts(hub, [workId], scratch.clock.now());
  await using browser = await chromium.launch(launchOptions());
  const page = await phone(browser, "light");
  await routeAsAlice(page, hub);

  let asked = Promise.withResolvers<() => void>();
  let isCut = false;
  await page.route(`${ORIGIN}/feed/**`, async (route) => {
    if (!isCut) return route.fallback();
    if (new URL(route.request().url()).pathname === "/feed/hello") {
      const { promise, resolve } = Promise.withResolvers<void>();
      asked.resolve(resolve);
      await promise;
    }
    await route.abort("internetdisconnected");
  });
  /** The next try to reconnect is under way, and the page has drawn it. */
  async function trying(): Promise<() => Promise<void>> {
    asked = Promise.withResolvers();
    const fail = await asked.promise;
    await page.evaluate(() => {
      const view = globalThis as unknown as Window;
      return new Promise<void>((drawn) =>
        view.requestAnimationFrame(() =>
          view.requestAnimationFrame(() => drawn()),
        ),
      );
    });
    return async () => {
      fail();
      await page.locator(".view-grid:not([data-covered])").waitFor({ timeout });
    };
  }

  await page.goto(`${ORIGIN}/#work`);
  const active = radio(page, "Being worked on");
  const queue = radio(page, "Queue");
  await radio(page, "Being worked on 1").waitFor({ timeout });
  await page.getByText("Live", { exact: true }).waitFor({ timeout });
  isCut = true;

  // The try begins and fails while the key is down.
  await queue.focus();
  await page.keyboard.down("Space");
  await (await trying())();
  await page.keyboard.up("Space");
  expect(await queue.isChecked()).toBe(true);

  // It begins before the focus moves, and fails before the key.
  let fail = await trying();
  await active.focus();
  await fail();
  await page.keyboard.press("Space");
  expect(await active.isChecked()).toBe(true);

  // Letters stay in the search. On the page itself "g", "i" opens the Inbox.
  // It hides once a try lasts, and only the test moves the clock of that.
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Animation.enable");
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 0 });
  const search = page.locator(".query-find input");
  await search.focus();
  await page.keyboard.type("bi");
  fail = await trying();
  await page.keyboard.type("gi");

  // What is typed shows for 0.4 seconds of a try, and no longer.
  expect(
    await search.evaluate(
      (field) =>
        (globalThis as unknown as Window).getComputedStyle(field)
          .transitionDelay,
    ),
  ).toBe("0.4s");

  // All that is of the work is hidden meanwhile, the numbers as well.
  expect(await page.getByText("Write the import summary").isVisible()).toBe(
    false,
  );
  expect(await page.locator(".results-panel").isVisible()).toBe(false);
  for (const count of await page.locator(".work-group-count").all())
    expect(await count.isVisible()).toBe(false);
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 1 });
  await search.waitFor({ state: "hidden", timeout });
  await fail();
  expect(await search.inputValue()).toBe("bigi");

  // Only Work keeps what is typed. Merge hides its search at once.
  await cdp.send("Animation.setPlaybackRate", { playbackRate: 0 });
  await page.goto(`${ORIGIN}/#merge`);
  await page.locator('[data-section="merge"]').waitFor({ timeout });
  await search.focus();
  await page.keyboard.type("bi");
  expect(await search.inputValue()).toBe("bi");
  fail = await trying();
  expect(await search.isVisible()).toBe(false);
  await fail();
}, 60_000);
