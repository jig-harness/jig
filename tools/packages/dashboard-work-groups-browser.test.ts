import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type Page, webkit } from "playwright-core";
import { trackerPartition } from "../../packages/hub/src/storage/records.ts";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { buildPackage } from "./build-package.ts";
import { forwardAsAlice, launchOptions } from "./dashboard-browser-fixture.ts";
import { enrollmentScratch, ORIGIN } from "./hub-enrollment-fixture.ts";
import { terms } from "./hub-viewer-requests.ts";
import {
  FORGE,
  keepIssue,
  keepPull,
  openWork,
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
  storeWork(hub, (db) => {
    for (const number of [50, 51, 52, 91]) {
      const id = `issue:${FORGE}:1001:${number}`;
      db.run(`INSERT INTO work_order VALUES ('work',?, ?,1,1,NULL,1,'{}')`, [
        id,
        id,
      ]);
      db.run(
        `INSERT INTO attempt VALUES ('work',?,1,?,'boot',1,?,?,NULL,NULL,NULL,1)`,
        [id, "d".repeat(32), `lease-${number}`, scratch.clock.now() + 120_000],
      );
    }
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
        await outside.click();
        await page.waitForURL(/work=outside/, { timeout });
        await page
          .getByText("In Review", { exact: true })
          .first()
          .waitFor({ timeout });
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
