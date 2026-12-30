// Scope: the button "One more round" in Chromium on a real Hub: the page says
// what the round waits for, that it started and that it ended, also after a
// reload, to a second person and over a restart of the Hub; and what holds a
// round back for an hour, in Work and in Merge. At desktop and phone widths, in
// the light and the dark theme.
import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { strict as assert } from "node:assert";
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
import { ORIGIN, type TestHub } from "./hub-enrollment-fixture.ts";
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

    await restarts.during(() => hub.restart());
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

async function routeHarness(
  originOrHub: string | Pick<TestHub, "listeners">,
  restarts = hubRestarts(),
) {
  let handler: ((route: unknown) => Promise<void>) | undefined;
  const page = {
    route: async (_pattern: string, fn: (route: unknown) => Promise<void>) => {
      handler = fn;
    },
  };
  const hub =
    typeof originOrHub === "string"
      ? ({
          listeners: {
            auth: { origin: originOrHub },
            feed: { origin: originOrHub },
          },
        } as never)
      : originOrHub;
  await routeAsAlice(page as never, hub, undefined, restarts);
  const run = async (
    opts: {
      url?: string;
      postData?: string | null;
      allHeaders?: () => Promise<Record<string, string>>;
    } = {},
  ) => {
    let aborted: string | undefined;
    let fulfilled:
      | { status: number; headers: Record<string, string>; body: Buffer }
      | undefined;
    if (!handler) throw new Error("expected route handler");
    await handler({
      request: () => ({
        url: () => opts.url ?? `${ORIGIN}/feed/changes`,
        method: () => "POST",
        allHeaders: opts.allHeaders ?? (async () => ({})),
        postData: () => opts.postData ?? null,
      }),
      fulfill: async (reply: {
        status: number;
        headers: Record<string, string>;
        body: Buffer;
      }) => {
        fulfilled = reply;
      },
      abort: async (code: string) => {
        aborted = code;
      },
    });
    return { aborted, fulfilled };
  };
  return { restarts, run };
}

async function withFetch(
  fake: (...args: Parameters<typeof fetch>) => Promise<Response>,
  run: () => Promise<void>,
) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = fake as unknown as typeof fetch;
  try {
    await run();
  } finally {
    globalThis.fetch = realFetch;
  }
}

test("routeAsAlice rethrows ECONNREFUSED without a restart and aborts it during one", async () => {
  const closed = Bun.serve({ port: 0, fetch: () => new Response("ok") });
  const closedOrigin = closed.url.origin;
  closed.stop(true);
  const { restarts, run } = await routeHarness(closedOrigin);
  await expect(run()).rejects.toThrow();
  await restarts.during(async () => {
    expect((await run()).aborted).toBe("connectionrefused");
  });
});

test("routeAsAlice aborts a fetch cut off by a restart that starts after fetch begins", async () => {
  const { restarts, run } = await routeHarness("http://127.0.0.1:1");
  await withFetch(
    async () => {
      await restarts.during(async () => undefined);
      throw Object.assign(new Error("cut off"), { code: "ECONNRESET" });
    },
    async () => {
      expect((await run()).aborted).toBe("connectionrefused");
    },
  );
});

test("routeAsAlice rethrows fetch ECONNRESET after a restart that finished during allHeaders", async () => {
  const { restarts, run } = await routeHarness("http://127.0.0.1:1");
  await withFetch(
    async () => {
      throw Object.assign(new Error("post-restart reset"), {
        code: "ECONNRESET",
      });
    },
    async () => {
      await expect(
        run({
          allHeaders: async () => {
            await restarts.during(async () => undefined);
            return {};
          },
        }),
      ).rejects.toThrow("post-restart reset");
    },
  );
});

test("routeAsAlice rethrows coded allHeaders and JSON parse errors during a restart", async () => {
  const { restarts, run } = await routeHarness("http://127.0.0.1:1");
  await restarts.during(async () => {
    await expect(run({ postData: "{bad-json" })).rejects.toThrow(SyntaxError);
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
});

test("routeAsAlice rethrows coded response.headers errors during a restart", async () => {
  const { restarts, run } = await routeHarness("http://127.0.0.1:1");
  await withFetch(
    async () =>
      ({
        status: 200,
        get headers() {
          throw Object.assign(new Error("response headers reset"), {
            code: "ECONNRESET",
          });
        },
        arrayBuffer: async () => new ArrayBuffer(0),
      }) as unknown as Response,
    async () => {
      await restarts.during(async () => {
        await expect(run()).rejects.toThrow("response headers reset");
      });
    },
  );
});

test("routeAsAlice rethrows coded response.arrayBuffer errors during a restart", async () => {
  const { restarts, run } = await routeHarness("http://127.0.0.1:1");
  await withFetch(
    async () =>
      ({
        status: 200,
        headers: new Headers(),
        arrayBuffer: async () => {
          throw Object.assign(new Error("body reset"), { code: "ECONNRESET" });
        },
      }) as unknown as Response,
    async () => {
      await restarts.during(async () => {
        await expect(run()).rejects.toThrow("body reset");
      });
    },
  );
});

test.each([
  "ECONNREFUSED",
  "ECONNRESET",
  "ECONNABORTED",
  "EPIPE",
  "ConnectionRefused",
  "ConnectionClosed",
  "FailedToOpenSocket",
])(
  "routeAsAlice aborts fetch %s during a restart and nested cause.code",
  async (code) => {
    const { restarts, run } = await routeHarness("http://127.0.0.1:1");
    await withFetch(
      async () => {
        throw new TypeError("fetch failed", {
          cause: Object.assign(new Error(code), { code }),
        });
      },
      async () => {
        await expect(run()).rejects.toThrow("fetch failed");
        await restarts.during(async () => {
          expect((await run()).aborted).toBe("connectionrefused");
        });
      },
    );
  },
);

test("routeAsAlice rethrows non-restart fetch errors during a restart", async () => {
  const { restarts, run } = await routeHarness("http://127.0.0.1:1");
  await withFetch(
    async () => {
      throw new DOMException("The operation timed out.", "TimeoutError");
    },
    async () => {
      await restarts.during(async () => {
        await expect(run()).rejects.toThrow("The operation timed out.");
      });
    },
  );
  await withFetch(
    async () => {
      throw Object.assign(new Error("other error"), { code: "ERR_OTHER" });
    },
    async () => {
      await restarts.during(async () => {
        await expect(run()).rejects.toThrow("other error");
      });
    },
  );
});

test("routeAsAlice fulfills normal responses with status, headers, and body", async () => {
  const { run } = await routeHarness("http://127.0.0.1:1");
  await withFetch(
    async () =>
      new Response("ok", { status: 201, headers: { "x-check": "yes" } }),
    async () => {
      const ok = await run();
      expect(ok.aborted).toBeUndefined();
      expect(ok.fulfilled?.status).toBe(201);
      expect(ok.fulfilled?.headers["x-check"]).toBe("yes");
      expect(ok.fulfilled?.body.toString("utf8")).toBe("ok");
    },
  );
});

test("routeAsAlice aborts stopped-Hub listener assertions only during a restart and after request prep", async () => {
  let stopped = true;
  let otherError: Error | undefined;
  const hub = {
    get listeners() {
      if (otherError) throw otherError;
      if (stopped) assert.fail("the Hub is stopped");
      return {
        auth: { origin: "http://127.0.0.1:1" },
        feed: { origin: "http://127.0.0.1:1" },
      };
    },
  } as unknown as Pick<TestHub, "listeners">;
  const { restarts, run } = await routeHarness(hub);
  await expect(run()).rejects.toThrow("the Hub is stopped");
  await restarts.during(async () => {
    expect((await run()).aborted).toBe("connectionrefused");
    expect((await run({ url: `${ORIGIN}/` })).aborted).toBe(
      "connectionrefused",
    );
    await expect(run({ postData: "{bad-json" })).rejects.toThrow(SyntaxError);
    await expect(
      run({
        allHeaders: async () => {
          throw Object.assign(new Error("headers failed"), {
            code: "ECONNRESET",
          });
        },
      }),
    ).rejects.toThrow("headers failed");
    otherError = new Error("the Hub is stopped");
    await expect(run()).rejects.toThrow("the Hub is stopped");
    otherError = Object.assign(new Error("other assertion"), {
      code: "ERR_ASSERTION",
    });
    await expect(run()).rejects.toThrow("other assertion");
    otherError = undefined;
  });
  await expect(run()).rejects.toThrow("the Hub is stopped");
  await withFetch(
    async () => new Response("after-restart", { status: 200 }),
    async () => {
      const ok = await run({
        allHeaders: async () => {
          await restarts.during(async () => {
            stopped = false;
          });
          return {};
        },
      });
      expect(ok.aborted).toBeUndefined();
      expect(ok.fulfilled?.status).toBe(200);
      expect(ok.fulfilled?.body.toString("utf8")).toBe("after-restart");
    },
  );
});
