import { expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { chromium, type Browser, type Page, webkit } from "playwright-core";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { buildPackage } from "./build-package.ts";
import { forwardAsAlice, launchOptions } from "./dashboard-browser-fixture.ts";
import { enrollmentScratch, ORIGIN } from "./hub-enrollment-fixture.ts";
import { FORGE, keepIssue, openWork, storeWork } from "./hub-work-fixture.ts";

const timeout = 20_000;

async function phone(browser: Browser, colorScheme: "light" | "dark") {
  return browser.newPage({
    viewport: { width: 360, height: 800 },
    colorScheme,
    serviceWorkers: "block",
  });
}

const radio = (page: Page, name: string) => page.getByRole("radio", { name });

test("Work choices fit on a phone, use keyboard navigation, and follow browser history", async () => {
  using scratch = enrollmentScratch({ realTime: true });
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(
    join(import.meta.dirname, "../.."),
    "packages/app",
    dir,
  );
  await using hub = await openWork(scratch, { relay: loadRelay(dir, digest) });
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
      },
    );
  }
  await keepIssue(hub, `issue:${FORGE}:1001:90`, scratch.clock.now(), {
    title: "Add a keyboard shortcut",
    workflowState: "backlogged",
  });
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
        const search = page.getByRole("searchbox", { name: "Find work" });
        await search.fill("keyboard shortcut");
        const match = page.getByRole("button", { name: "Backlog (1)" });
        await match.waitFor({ timeout });
        await match.click();
        await page
          .getByRole("link", { name: "Add a keyboard shortcut" })
          .first()
          .waitFor({ timeout });
        expect(await radio(page, "Backlog 1").isChecked()).toBe(true);
        await page.goto(`${ORIGIN}/#work`);
        await page.waitForURL(/work=backlog/, { timeout });
        expect(await radio(page, "Backlog 4,482").isChecked({ timeout })).toBe(
          true,
        );
      } finally {
        await page.unrouteAll({ behavior: "ignoreErrors" });
        await page.close();
        requests.length = 0;
      }
    }
  }
}, 120_000);
