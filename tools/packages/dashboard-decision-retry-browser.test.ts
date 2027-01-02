// Browser retry records against a whole Hub. The network and the browser store
// can fail independently, including while another tab has a press in flight.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Browser,
  type BrowserContext,
  chromium,
  type Page,
  type Route,
} from "playwright-core";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { buildPackage } from "./build-package.ts";
import {
  forwardAsAlice,
  launchOptions,
  routeAsAlice,
} from "./dashboard-browser-fixture.ts";
import {
  act,
  ENDPOINT,
  option,
  pressCard,
  says,
  status,
  WAIT,
} from "./dashboard-decision-card.ts";
import { askedAlice } from "./hub-decision-fixture.ts";
import { enrollmentScratch, ORIGIN } from "./hub-enrollment-fixture.ts";
import {
  asked,
  newTopic,
  openTopicHub,
  question,
  type TopicHub,
} from "./hub-topic-write-fixture.ts";

const ROOT = join(import.meta.dirname, "../..");
const PHONE = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
};
const DESKTOP = { viewport: { width: 1280, height: 800 } };

const scratch = enrollmentScratch();
let opened: TopicHub;
let agent: Readonly<Record<string, string>>;
let browser: Browser;

beforeAll(async () => {
  const dir = join(scratch.directory, "relay");
  const { digest } = await buildPackage(ROOT, "packages/app", dir);
  opened = await openTopicHub("SQLite", scratch, {
    relay: loadRelay(dir, digest),
  });
  ({ agent } = await askedAlice(opened, [question("First")]));
  browser = await chromium.launch(launchOptions());
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await opened?.[Symbol.asyncDispose]();
  scratch[Symbol.dispose]();
}, 30_000);

async function newCard(title: string): Promise<string> {
  const { hub } = opened;
  const topic = await newTopic(hub, agent, { title });
  const result = await asked(hub, agent, topic, [question("Retry")]);
  const first = result.asked[0];
  if (!first) throw new Error("The new question is missing");
  return first.askId;
}

async function visit(
  options: object,
  askId: string,
  opening: Promise<BrowserContext> = browser.newContext({
    serviceWorkers: "block",
    ...options,
  }),
) {
  const context = await opening;
  const page = await context.newPage();
  await routeAsAlice(page, opened.hub);
  await page.goto(`${ORIGIN}/#inbox/${askId}`, {
    waitUntil: "domcontentloaded",
    ...WAIT,
  });
  return {
    page,
    context,
    async [Symbol.asyncDispose]() {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    },
  };
}

describe("retry records on the question card", () => {
  const tells = "**/feed/decisions/tell";
  // These expressions run in the browser, which supplies the IndexedDB API.
  const kept = (
    page: Page,
    change: "" | "damage" | "age" | "other release" = "",
  ) =>
    page.evaluate<readonly { asked: { text?: string } }[]>(`(async () => {
      const change = ${JSON.stringify(change)};
      const database = await new Promise((resolve, reject) => {
        const open = indexedDB.open("jig-relay-view");
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
      });
      try {
        return await new Promise((resolve, reject) => {
          const transaction = database.transaction("head", change ? "readwrite" : "readonly");
          const store = transaction.objectStore("head");
          const read = store.get("question-presses");
          read.onsuccess = () => {
            if (change === "damage") store.put("{unfinished", "question-presses");
            if (change === "other release") {
              const signIn = localStorage.getItem("jig-relay-keep-ended");
              store.put({ format: 2, gen: "old", signIn }, "view");
            }
            if (change === "age") {
              for (const press of read.result.presses) press.expiresAtMs -= 86_401_000;
              store.put(read.result, "question-presses");
            }
          };
          transaction.oncomplete = () => resolve(read.result?.presses ?? []);
          transaction.onabort = () => reject(transaction.error);
        });
      } finally {
        database.close();
      }
    })()`);

  async function anotherTab(context: BrowserContext, askId: string) {
    const page = await context.newPage();
    await routeAsAlice(page, opened.hub);
    await page.goto(`${ORIGIN}/#inbox/${askId}`, WAIT);
    await option(page, "Left").waitFor(WAIT);
    return page;
  }

  test("two overlapping presses share one key", async () => {
    const askId = await newCard("Two tabs pressing together");
    await using visited = await visit(DESKTOP, askId);
    const { page, context } = visited;
    const second = await anotherTab(context, askId);
    expect(
      await page.evaluate("isSecureContext && Boolean(navigator.locks)"),
    ).toBe(true);
    const firstRequest = Promise.withResolvers<void>();
    const received = Promise.withResolvers<void>();
    const keys: string[] = [];
    for (const tab of [page, second]) {
      await tab.route(tells, async (route) => {
        keys.push(
          JSON.parse(route.request().postData() ?? "{}").payload.idempotencyKey,
        );
        if (keys.length === 1) firstRequest.resolve();
        if (keys.length === 2) received.resolve();
        await received.promise;
        await route.fallback();
      });
    }
    try {
      await act(page, "Explain this").click(WAIT);
      await firstRequest.promise;
      await act(second, "Explain this").click(WAIT);
      await Promise.all(
        [page, second].map((tab) => says(tab, /agent is asked/)),
      );
      expect(keys).toHaveLength(2);
      expect(new Set(keys).size).toBe(1);
      expect(
        await opened.rows("entry_comment", `entry_id='${askId}'`),
      ).toHaveLength(1);
    } finally {
      received.resolve();
    }
  }, 30_000);

  test("a fresh message uses a new key after another tab recovers the receipt", async () => {
    const askId = await newCard("A second message");
    await using visited = await visit(DESKTOP, askId);
    const { page, context } = visited;
    await page.route(
      tells,
      async (route) => {
        expect((await forwardAsAlice(route, opened.hub)).ok).toBe(true);
        await route.abort("connectionreset");
      },
      { times: 1 },
    );
    await pressCard(page, "words", true, false);
    await says(page, /your words may be recorded or not/);
    const second = await anotherTab(context, askId);
    await says(second, /Your earlier words may be recorded or not/);
    await pressCard(page, "words", true, false);
    await says(page, /Your words are recorded/);
    const delivered = () => opened.rows("entry_comment", `entry_id='${askId}'`);
    expect(await delivered()).toHaveLength(1);
    await pressCard(second, "words", true, false);
    await says(second, /Your words are recorded/);
    expect(await delivered()).toHaveLength(2);
  }, 30_000);

  test.each([
    ["words", "another tab settles them"],
    ["explain", "another tab settles them"],
    ["later", "another tab settles them"],
    ["words", "a day is over"],
  ] as const)(
    "lost %s pressed again offline are not denied once %s",
    async (press, ends) => {
      const askId = await newCard(`Lost ${press}, and then ${ends}`);
      await using visited = await visit(PHONE, askId);
      const { page, context } = visited;
      await option(page, "Left").waitFor(WAIT);
      await page.route(
        `**/feed/decisions/${ENDPOINT[press]}`,
        async (route) => {
          expect((await forwardAsAlice(route, opened.hub)).ok).toBe(true);
          await context.setOffline(true);
          await route.abort("connectionreset");
        },
        { times: 1 },
      );
      await pressCard(page, press, false, true);
      await says(page, /may be recorded or not/);
      await page.locator('[data-phase="offline"]').first().waitFor(WAIT);
      await pressCard(page, press, false, true);
      await says(page, /^No connection to Jig\. Your earlier/);
      // This tab stays away until the press is settled.
      const feed = "**/feed/**";
      const away = (route: Route) => route.abort("connectionreset");
      await page.route(feed, away);
      await context.setOffline(false);
      if (ends === "a day is over") await kept(page, "age");
      else {
        const second = await anotherTab(context, askId);
        if (press !== "later") await pressCard(second, press, false, true);
        await says(second, /are recorded|is asked|^Put aside until/);
        await expect.poll(() => kept(second), WAIT).toEqual([]);
      }
      await page.unroute(feed, away);
      await says(
        page,
        press === "later" ? /^Put aside until/ : /^Waits for your answer/,
      );
      if (press !== "later")
        expect(
          await opened.rows("entry_comment", `entry_id='${askId}'`),
        ).toHaveLength(1);
    },
    60_000,
  );

  test("a damaged retry record does not stop a new press", async () => {
    const askId = await newCard("Damaged browser record");
    await using visited = await visit(DESKTOP, askId);
    const { page } = visited;
    await page.route(tells, (route) => route.abort("connectionreset"), {
      times: 1,
    });
    await pressCard(page, "explain", true, false);
    await says(page, /may be recorded or not/);
    expect(await kept(page)).toHaveLength(1);
    await kept(page, "damage");
    await pressCard(page, "explain", true, false);
    await expect
      .poll(() => status(page).textContent(), { timeout: WAIT.timeout })
      .toMatch(/agent is asked|can’t keep/);
    expect(await status(page).textContent()).toMatch(/agent is asked/);
    expect(await kept(page)).toEqual([]);
  }, 30_000);

  test("sign-out removes a lost press kept by another tab", async () => {
    const askId = await newCard("Sign out with a lost reply");
    await using visited = await visit(PHONE, askId);
    const { page, context } = visited;
    await page.route(tells, (route) => route.abort("connectionreset"), {
      times: 1,
    });
    await pressCard(page, "words", false, true);
    await says(page, /may be recorded or not/);
    const account = await context.newPage();
    await routeAsAlice(account, opened.hub);
    await account.goto(`${ORIGIN}/#account`, WAIT);
    expect(await kept(account)).toHaveLength(1);
    await account
      .getByRole("button", { name: /Session and access/ })
      .click(WAIT);
    await account
      .getByRole("button", { name: "Sign out", exact: true })
      .filter({ visible: true })
      .first()
      .click(WAIT);
    await account
      .getByText("This device gets no more notices.", { exact: false })
      .first()
      .waitFor(WAIT);
    expect(await kept(account)).toEqual([]);
  }, 30_000);

  test("a kept press expires after one day and uses a different mark on another device", async () => {
    const askId = await newCard("A short-lived retry");
    await using one = await visit(DESKTOP, askId);
    await using two = await visit(DESKTOP, askId);
    async function loseAndReadMark(page: Page) {
      await page.route(tells, (route) => route.abort("connectionreset"), {
        times: 1,
      });
      await pressCard(page, "words", true, false);
      await says(page, /may be recorded or not/);
      const [press] = await kept(page);
      if (!press) throw new Error("The browser did not keep the lost press");
      return press.asked.text;
    }
    const first = await loseAndReadMark(one.page);
    const second = await loseAndReadMark(two.page);
    const afterADay = new Date(Date.now() + 24 * 60 * 60_000 + 1_000);
    await one.page.clock.setSystemTime(afterADay);
    await one.page.reload(WAIT);
    await option(one.page, "Left").waitFor(WAIT);
    await expect.poll(() => kept(one.page), { timeout: 1_000 }).toEqual([]);
    expect(first).toMatch(/^[a-f0-9]{64}$/);
    expect(second).toMatch(/^[a-f0-9]{64}$/);
    expect(first).not.toEqual(second);
  }, 30_000);

  test("forgetting the device removes retries and stops keeping them", async () => {
    const askId = await newCard("Forget a retry");
    await using visited = await visit(PHONE, askId);
    const { page } = visited;
    const lose = async () => {
      await page.route(tells, (route) => route.abort("connectionreset"), {
        times: 1,
      });
      await pressCard(page, "words", false, true);
      await says(page, /may be recorded or not/);
    };
    await lose();
    expect(await kept(page)).toHaveLength(1);
    await page.goto(`${ORIGIN}/#account`, WAIT);
    await page.getByRole("button", { name: "Forget this device" }).tap(WAIT);
    await page
      .getByText("This device keeps nothing.", { exact: false })
      .first()
      .waitFor(WAIT);
    expect(await kept(page)).toEqual([]);
    await page.goto(`${ORIGIN}/#inbox/${askId}`, WAIT);
    await lose();
    expect(await kept(page)).toEqual([]);
  }, 30_000);

  test.each(["blocked", "full"] as const)(
    "a %s store leaves the press unsent and says so",
    async (failure) => {
      const askId = await newCard("A refused browser store");
      await using visited = await visit(DESKTOP, askId);
      const { page } = visited;
      let sent = 0;
      await page.route(tells, (route) => {
        sent += 1;
        return route.fallback();
      });
      await page.evaluate(`(() => {
        const kind = ${JSON.stringify(failure)};
        const { get, put } = IDBObjectStore.prototype;
        IDBObjectStore.prototype.get = function (key) {
          if (key === "question-presses" && kind === "blocked")
            throw new DOMException("Site storage is blocked", "SecurityError");
          return get.call(this, key);
        };
        IDBObjectStore.prototype.put = function (value, key) {
          if (key === "question-presses" && kind === "full")
            throw new DOMException("Site storage is full", "QuotaExceededError");
          return put.call(this, value, key);
        };
      })()`);
      await pressCard(page, "explain", true, false);
      await says(page, /This browser can’t keep this press/);
      expect(sent).toBe(0);
    },
    30_000,
  );

  const NO_DATABASE =
    'Object.defineProperty(window, "indexedDB", { value: undefined });';

  async function withoutDatabase() {
    const context = await browser.newContext({
      serviceWorkers: "block",
      ...DESKTOP,
    });
    await context.addInitScript(NO_DATABASE);
    return context;
  }

  /** Chromium's own setting "sites may store nothing". The database object is
   * still there then, and only refuses to open. */
  async function withoutStorage() {
    const profile = join(scratch.directory, "nothing-stored");
    mkdirSync(join(profile, "Default"), { recursive: true });
    writeFileSync(
      join(profile, "Default", "Preferences"),
      JSON.stringify({
        profile: { default_content_setting_values: { cookies: 2 } },
      }),
    );
    return await chromium.launchPersistentContext(profile, {
      ...launchOptions(),
      serviceWorkers: "block",
      ...DESKTOP,
    });
  }

  // One topic has all four questions: a person may begin 20 topics an hour.
  test.each([
    ["has no database", withoutDatabase, "undefined, local storage"],
    ["may store nothing", withoutStorage, "refused, no local storage"],
  ] as const)(
    "a browser that %s sends each press, and a repeat as the same one",
    async (name, open, has) => {
      const { hub } = opened;
      const topic = await newTopic(hub, agent, { title: `One that ${name}` });
      const all = ["answer", "words", "explain", "later"] as const;
      const { asked: cards } = await asked(
        hub,
        agent,
        topic,
        all.map((id) => question(id)),
      );
      await using visited = await visit({}, cards[0]?.askId ?? "", open());
      const { page } = visited;
      expect(
        await page.evaluate<string>(`(async () => {
          const database = window.indexedDB && await new Promise((resolve) => {
            const open = indexedDB.open("probe");
            open.onsuccess = () => resolve("opened");
            open.onerror = () => resolve("refused");
          });
          try {
            return database + (localStorage ? ", local storage" : "");
          } catch {
            return database + ", no local storage";
          }
        })()`),
      ).toBe(has);
      for (const [index, press] of all.entries()) {
        await page.goto(`${ORIGIN}/#inbox/${cards[index]?.askId}`, WAIT);
        await page
          .locator(".decision-card h2", { hasText: press })
          .waitFor(WAIT);
        const sent: unknown[] = [];
        const endpoint = `**/feed/decisions/${ENDPOINT[press]}`;
        const repeated = Promise.withResolvers<void>();
        await page.route(endpoint, async (route) => {
          sent.push(JSON.parse(route.request().postData() ?? "{}").payload);
          if (sent.length === 1) {
            expect((await forwardAsAlice(route, opened.hub)).ok).toBe(true);
            await route.abort("connectionreset");
            return;
          }
          repeated.resolve();
          await route.fallback();
        });
        // The page doesn't read what became of the press before the repeat.
        const lists = "**/feed/decisions/list";
        await page.route(lists, async (route) => {
          if (sent.length === 1) await repeated.promise;
          await route.fallback();
        });
        await pressCard(page, press, true, false);
        await says(page, /may be recorded or not/);
        expect(sent).toHaveLength(1);
        await pressCard(page, press, true, false);
        await says(page, /^Recorded|are recorded|is asked|^Put aside until/);
        expect(sent).toHaveLength(2);
        expect(sent[1]).toEqual(sent[0]);
        await page.unroute(endpoint);
        await page.unroute(lists);
      }
      expect(
        await opened.rows("ask_answer", `ask_id='${cards[0]?.askId}'`),
      ).toHaveLength(1);
      for (const { askId } of cards.slice(1, 3))
        expect(
          await opened.rows("entry_comment", `entry_id='${askId}'`),
        ).toHaveLength(1);
      await page.goto(`${ORIGIN}/#account`, WAIT);
      const kept = page.locator(".account-panel", { hasText: "This device" });
      await kept.getByText("keeps none.", { exact: false }).waitFor(WAIT);
      expect(await kept.allTextContents()).not.toContainEqual(
        expect.stringMatching(/keeps the last list|for up to a day/),
      );
    },
    60_000,
  );

  const panel = (of: Page) =>
    of.locator(".account-panel").filter({
      has: of.getByRole("heading", { name: "This device", exact: true }),
    });

  test("a forgotten device that loses its database is not offered to keep the list", async () => {
    await using visited = await visit({}, "");
    const { page, context } = visited;
    await page.goto(`${ORIGIN}/#account`, WAIT);
    await panel(page).getByText("Forget this device").click(WAIT);
    await panel(page).getByText("Keep the list on this device").waitFor(WAIT);
    await context.addInitScript(NO_DATABASE);
    await page.reload(WAIT);
    await panel(page).waitFor(WAIT);
    expect(await panel(page).textContent()).toContain("keeps none.");
    expect(await panel(page).getByRole("button").count()).toBe(0);
  }, 30_000);

  test("the Account page still offers to forget the list after a sign-out", async () => {
    await using signed = await visit({}, await newCard("A sign-out here"));
    const { page, context } = signed;
    const other = await context.newPage();
    await routeAsAlice(other, opened.hub);
    for (const tab of [page, other]) {
      await tab.goto(`${ORIGIN}/#account`, WAIT);
      await panel(tab).getByText("Forget this device").waitFor(WAIT);
    }
    await page.getByRole("button", { name: "Sign out" }).click(WAIT);
    await page.getByText(/^This device gets no more notices/).waitFor(WAIT);
    // The other tab is used again, and both open the page anew.
    await other.bringToFront();
    await other.locator("h1").click(WAIT);
    for (const tab of [page, other]) {
      await tab.evaluate('location.hash = "#work"');
      await tab.locator("h1", { hasText: "All work" }).waitFor(WAIT);
      await tab.evaluate('location.hash = "#account"');
      await panel(tab).waitFor(WAIT);
      expect(await panel(tab).textContent()).toContain("Forget this device");
    }
  }, 30_000);

  test("a list that another release kept goes without the lost press", async () => {
    const askId = await newCard("Another release beside this one");
    await using visited = await visit(DESKTOP, askId);
    const { page, context } = visited;
    await page.route(
      tells,
      async (route) => {
        expect((await forwardAsAlice(route, opened.hub)).ok).toBe(true);
        await route.abort("connectionreset");
      },
      { times: 1 },
    );
    await pressCard(page, "words", true, false);
    await says(page, /your words may be recorded or not/);
    await kept(page, "other release");
    await anotherTab(context, askId);
    expect(await kept(page)).toHaveLength(1);
    await pressCard(page, "words", true, false);
    await says(page, /Your words are recorded/);
    expect(
      await opened.rows("entry_comment", `entry_id='${askId}'`),
    ).toHaveLength(1);
  }, 30_000);
});
