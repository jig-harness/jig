// Scope: the button "One more round" in Chromium on a real Hub: the page says
// what the round waits for, that it started and that it ended, also after a
// reload, to a second person and over a restart of the Hub; and what holds a
// round back for an hour, in Work and in Merge. At desktop and phone widths, in
// the light and the dark theme.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, type Page } from "playwright-core";
import { buildPackage } from "./build-package.ts";
import {
  hubRestarts,
  launchOptions,
  routeAsAlice,
} from "./dashboard-browser-fixture.ts";
import { ORIGIN } from "./hub-enrollment-fixture.ts";
import { handedOff, PAGE } from "./hub-round-requests-fixture.ts";
import { terms } from "./hub-viewer-requests.ts";
import { MINUTE, PULL } from "./hub-work-fixture.ts";

const ROOT = join(import.meta.dirname, "../..");
/** What a page has to show within a minute; the test waits for much less. */
const SHOWS_MS = 20_000;
const asBob = { ...PAGE, "x-jig-viewer": "bob@example.com" };
const shots = process.env.JIG_ROUNDS_SCREENSHOTS;

async function shows(page: Page, words: string) {
  try {
    await page
      .locator("main")
      .getByText(words)
      .first()
      .waitFor({ timeout: SHOWS_MS });
  } catch {
    throw new Error(
      `the page does not say “${words}”: ${await page.locator("body").textContent()}`,
    );
  }
}

/** The page at both widths and in both themes, where somebody asked to see. */
async function picture(page: Page, name: string) {
  if (!shots) return;
  mkdirSync(shots, { recursive: true });
  for (const theme of ["light", "dark"] as const)
    for (const width of [1280, 390]) {
      await page.emulateMedia({ colorScheme: theme });
      await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
      await page.screenshot({
        path: join(shots, `${name}-${width}-${theme}.png`),
        fullPage: true,
        animations: "disabled",
      });
    }
  await page.emulateMedia({ colorScheme: "light" });
  await page.setViewportSize({ width: 1280, height: 800 });
}

test("after One more round every page says what the round waits for and that it started", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-rounds-"));
  const { digest } = await buildPackage(ROOT, "packages/app", dir);
  await using on = await handedOff(undefined, { dir, digest });
  const { hub, scratch } = on;
  await hub.admin.allowViewer({
    ...terms,
    viewer: "front:bob@example.com",
    capabilities: ["work.read"],
  });
  const restarts = hubRestarts();
  const browser = await chromium.launch(launchOptions());
  try {
    const open = async (viewer: Record<string, string>, address: string) => {
      const page = await browser.newPage({
        viewport: { width: 1280, height: 800 },
        serviceWorkers: "block",
      });
      await routeAsAlice(page, hub, viewer, restarts);
      await page.goto(`${ORIGIN}/${address}`, {
        waitUntil: "domcontentloaded",
        timeout: SHOWS_MS,
      });
      return page;
    };
    const work = `#work/${encodeURIComponent(PULL)}`;
    const bob = await open(asBob, work);
    await shows(bob, "Two repair rounds in a row left the commit as it was");

    const alice = await open(PAGE, "#inbox");
    await alice.locator(".inbox-row .record-title").first().click();
    const button = alice.getByRole("button", { name: "One more round" });
    await button.waitFor({ timeout: SHOWS_MS });
    await picture(alice, "1-card");
    await button.click();
    await alice.getByRole("button", { name: "Ask for one round" }).click();
    await shows(alice, "Decision receipt");
    const waits =
      "waits until Jig has read the pull request from GitHub again.";
    await shows(alice, waits);
    await shows(bob, waits);
    await picture(alice, "2-pressed");

    // After a reload the address of the card still tells it.
    await alice.reload({ waitUntil: "domcontentloaded" });
    await shows(alice, "This item is no longer in your Inbox.");
    await shows(alice, waits);
    await picture(alice, "3-reloaded");

    await restarts.during(() =>
      hub.restart(Number(new URL(hub.pin.hubUrl).port)),
    );
    scratch.advance(1000);
    await on.read();
    for (const page of [alice, bob])
      await shows(page, "waits for a machine to take it.");

    expect(await on.offer()).toMatchObject({ ok: true, changed: true });
    const end = await on.claim();
    for (const page of [alice, bob]) await shows(page, "has started.");
    await picture(bob, "4-started");
    await end();
    for (const page of [alice, bob])
      await shows(page, "has started and ended.");

    // One press was one round.
    await on.read();
    expect(on.due()).toEqual([]);
    using db = new Database(hub.config.databasePath, { readonly: true });
    expect(
      db
        .query("SELECT count(*) AS n FROM control_request WHERE action='retry'")
        .get(),
    ).toEqual({ n: 1 });

    // An hour later both pages of the pull request say what holds it back.
    scratch.advance(61 * MINUTE);
    await on.read();
    const held = "a person has to ask for one more or push.";
    await shows(bob, held);
    await picture(bob, "5-held-work");
    const merge = await open(asBob, `#merge/${encodeURIComponent(PULL)}`);
    await shows(merge, held);
    await picture(merge, "6-held-merge");
    for (const page of [bob, merge])
      expect(
        await page
          .locator("main")
          .evaluate((node) => node.scrollWidth <= node.clientWidth),
      ).toBe(true);
  } finally {
    await browser.close();
    rmSync(dir, { recursive: true, force: true });
  }
  // Full packages/app build plus Chromium over three pages.
}, 120_000);

test("routeAsAlice aborts only restart-caused connection errors, not unrelated errors after a restart", async () => {
  const restarts = hubRestarts();
  const server = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  const closedOrigin = server.url.origin;
  await server.stop(true);

  let handler: ((route: unknown) => Promise<void>) | undefined;
  const page = {
    route: async (_url: string, fn: (route: unknown) => Promise<void>) => {
      handler = fn;
    },
  };
  await routeAsAlice(
    page as never,
    {
      listeners: {
        auth: { origin: closedOrigin },
        feed: { origin: closedOrigin },
      },
    } as never,
    PAGE,
    restarts,
  );
  const run = async (opts: {
    url?: string;
    postData?: string | null;
    allHeaders?: () => Promise<Record<string, string>>;
  }) => {
    let aborted: string | undefined;
    if (!handler) throw new Error("expected route handler");
    await handler({
      request: () => ({
        url: () => opts.url ?? `${ORIGIN}/feed/changes`,
        method: () => "POST",
        allHeaders: opts.allHeaders ?? (async () => ({})),
        postData: () => opts.postData ?? null,
      }),
      fulfill: async () => undefined,
      abort: async (code: string) => {
        aborted = code;
      },
    });
    return aborted;
  };

  // Without a restart, ECONNREFUSED throws.
  await expect(run({})).rejects.toThrow();

  // During a restart, ECONNREFUSED is aborted as connectionrefused.
  await restarts.during(async () => {
    expect(await run({})).toBe("connectionrefused");
  });

  // During a restart, a malformed JSON payload (SyntaxError) is NOT swallowed.
  await restarts.during(async () => {
    await expect(run({ postData: "{bad-json" })).rejects.toThrow(SyntaxError);
  });

  // During a restart, a coded ECONNRESET from request.allHeaders() before fetch is NOT swallowed.
  await restarts.during(async () => {
    await expect(
      run({
        allHeaders: async () => {
          throw Object.assign(new Error("headers reset"), {
            code: "ECONNRESET",
          });
        },
      }),
    ).rejects.toThrow("headers reset");
  });

  // During a restart, a timeout error is NOT swallowed.
  await restarts.during(async () => {
    await expect(
      run({
        allHeaders: async () => {
          throw new DOMException("The operation timed out.", "TimeoutError");
        },
      }),
    ).rejects.toThrow("The operation timed out.");
  });
});
