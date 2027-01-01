// Scope: a person answers an agent's question from a topic on its Inbox card in
// Chromium, against a whole Hub: with one press by touch and by key, and with
// nothing moving; after somebody else, over a newer version, without a
// connection, and where no answer can be given. An answer from the agent's chat
// is shown as reported.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type Browser,
  type BrowserContext,
  chromium,
  type Page,
} from "playwright-core";
import { firstWords } from "../../packages/app/src/decision-words.ts";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import type { DecisionCard } from "../../packages/protocol/src/decision-calls.ts";
import { buildPackage } from "./build-package.ts";
import { launchOptions, routeAsAlice } from "./dashboard-browser-fixture.ts";
import {
  answerTo,
  askBobToo,
  askedAlice,
  bobsPage,
  cardOf,
  pageOf,
  pressAnswer,
} from "./hub-decision-fixture.ts";
import { enrollmentScratch, ORIGIN } from "./hub-enrollment-fixture.ts";
import { report } from "./hub-topic-report-fixture.ts";
import {
  asBob,
  asked,
  newTopic,
  openTopicHub,
  question,
  type TopicHub,
} from "./hub-topic-write-fixture.ts";

const ROOT = join(import.meta.dirname, "../..");
const WAIT = { timeout: 15_000 };
/** A reply that was lost, after somebody else's answer. */
const unknownAfterAnswer = (name: string) =>
  `${firstWords(name, "on Dec 28", false)} The agent has not received it yet. Jig’s reply did not arrive, so your request may be recorded or not. Sending it again is safe.`;
const PHONE = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
};
/** So low that the button and the top of the card are never in sight at once. */
const LOW_PHONE = { ...PHONE, viewport: { width: 390, height: 480 } };
const DESKTOP = { viewport: { width: 1280, height: 800 } };

const scratches: ReturnType<typeof enrollmentScratch>[] = [];
const scratch = () => {
  const made = enrollmentScratch();
  scratches.push(made);
  return made;
};
let browser: Browser;
let relay: ReturnType<typeof loadRelay>;
let opened: TopicHub;
let agents: Awaited<ReturnType<typeof askedAlice>>;

const asking = [
  question("Touch"),
  question("Keys", { stopped: true }),
  question("Lost"),
  question("Bob"),
  question("Guarded", { options: { reversible: false } }),
];
const more = [question("Version"), question("Later")];
const card = (index: number) => agents.cards[index] as DecisionCard;

beforeAll(async () => {
  const built = scratch();
  const dir = join(built.directory, "relay");
  const { digest } = await buildPackage(ROOT, "packages/app", dir);
  relay = loadRelay(dir, digest);
  opened = await openTopicHub("SQLite", scratch(), { relay });
  agents = await askedAlice(opened, asking);
  const { agent, lead, page, cards } = agents;
  const { asked: others } = await asked(opened.hub, agent, lead, more);
  for (const { askId } of others)
    cards.push(await cardOf(opened.hub, page, askId));
  browser = await chromium.launch(launchOptions());
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await opened?.[Symbol.asyncDispose]();
  for (const made of scratches) made[Symbol.dispose]();
}, 30_000);

/** The Inbox as this person sees it, ended with the test. */
async function visit(
  options: object,
  hash = "",
  who?: Readonly<Record<string, string>>,
  held?: DecisionCard,
) {
  const context = await browser.newContext({
    serviceWorkers: "block",
    ...options,
  });
  const page = await context.newPage();
  await routeAsAlice(page, opened.hub, who);
  if (held) await holdBack(page, held);
  await page.goto(`${ORIGIN}/#inbox${hash}`, {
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

const status = (page: Page) => page.locator(".decision-status");
const says = (page: Page, text: string | RegExp) =>
  status(page)
    .filter({ hasText: text })
    .waitFor(WAIT)
    .catch(async (cause: unknown) => {
      throw new Error(`The card says: ${await status(page).textContent()}`, {
        cause,
      });
    });
/** The line at the button. */
const note = (page: Page) => page.locator(".decision-note");
const send = (page: Page) => page.locator(".decision-send");
const option = (page: Page, name: string) =>
  page.locator(".decision-card .answer-option", { hasText: name });
const act = (page: Page, name: string) =>
  page.locator(".decision-card").getByRole("button", { name, exact: true });

/** Where everything on the card stands in the window, but what comes below its
 * controls. */
const places = (page: Page) =>
  page
    .locator(
      ".decision-card :is(h2, .decision-status, .answer-option, .button, details):not(.decision-below *)",
    )
    .evaluateAll((nodes) =>
      nodes.map((node) => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return [node.className || node.tagName, x, y, width, height];
      }),
    );
/** The places once the window has come to rest. */
async function atRest(page: Page) {
  let last = await places(page);
  for (let look = 0; look < 40; look += 1) {
    await page.waitForTimeout(50);
    const next = await places(page);
    if (Bun.deepEquals(next, last)) return next;
    last = next;
  }
  throw new Error("The card does not come to rest");
}
const hasFocus = async (page: Page) =>
  (await page.locator(".decision-send:focus").count()) === 1;

async function storedAnswers(askId: string) {
  const rows = await opened.rows("ask_answer", `ask_id='${askId}'`);
  return rows.map((row) => row.option_id);
}

test("one key sends it beside the list, where focus and card stay", async () => {
  await using visited = await visit({ viewport: { width: 1280, height: 480 } });
  const { page } = visited;
  // What stops work stands first, and then the oldest.
  await page.locator(".inbox-row .record-title").first().waitFor(WAIT);
  expect(
    await page.locator(".inbox-row .record-title").allTextContents(),
  ).toEqual(
    ["Keys", "Touch", "Lost", "Bob", "Guarded", "Version", "Later"].map(
      (id) => `Which way for ${id}?`,
    ),
  );
  expect(await page.locator(".inbox-tabs a").allTextContents()).toEqual([
    "All 7 items waiting",
    "Decisions 7 decisions waiting",
    "Tasks ",
    "Merges ",
  ]);
  // The first question stands open beside the list.
  await says(page, /^Waits for your answer\.$/);
  const waits = page.locator(".decision-card h3").first();
  expect(await waits.textContent()).toBe("Stands still until then");
  expect(await page.locator(".decision-card .eyebrow").textContent()).toBe(
    "D2 / Where the shelf goes",
  );
  const radio = page.locator(".decision-card input").first();
  await radio.focus();
  await page.keyboard.press("Space");
  expect(await send(page).textContent()).toBe("Send “Right”");
  for (let step = 0; step < 6 && !(await hasFocus(page)); step += 1)
    await page.keyboard.press("Tab");
  expect(await hasFocus(page)).toBe(true);
  // Near the page's end a list that gets shorter would pull the card along.
  await page.locator("html").evaluate((node) => {
    node.scrollTop = node.scrollHeight;
    node.scrollTop -= 24;
  });
  const before = await atRest(page);
  await page.keyboard.press("Enter");
  // The same key again, before and after the Hub's reply, sends nothing.
  await page.keyboard.press("Enter");
  await says(page, /^Recorded /);
  await page.keyboard.press("Enter");
  // The next read takes the question from the ones that wait, so that the list
  // is shorter. The card stays where it is.
  await page
    .locator("section", {
      has: page.getByRole("heading", { name: /^Recent outcomes/ }),
    })
    .locator(`[data-focus="${card(1).askId}"]`)
    .waitFor(WAIT);
  expect(await waits.textContent()).toBe("What waited for this");
  expect(await atRest(page)).toEqual(before);
  expect(await hasFocus(page)).toBe(true);
  expect(await page.locator(".decision-card h2").textContent()).toBe(
    "Which way for Keys?",
  );
  expect(await storedAnswers(card(1).askId)).toEqual(["o1"]);
}, 60_000);

test("one touch sends the chosen answer on a phone, and nothing moves", async () => {
  await using visited = await visit(PHONE);
  const { page } = visited;
  const { askId } = card(0);
  await page.getByRole("link", { name: "Which way for Touch?" }).tap(WAIT);
  await says(page, "Waits for your answer.");
  // The recommended option stands first, and none is chosen in advance.
  expect(
    await page
      .locator(".decision-card .answer-option strong")
      .allTextContents(),
  ).toEqual(["Right", "Left"]);
  expect(await page.locator(".decision-card input:checked").count()).toBe(0);
  expect(await send(page).textContent()).toBe("Choose an answer");
  await send(page).tap({ force: true, ...WAIT });
  expect(await storedAnswers(askId)).toEqual([]);

  const before = await places(page);
  await option(page, "Left").tap(WAIT);
  expect(await send(page).textContent()).toBe("Send “Left”");
  await send(page).scrollIntoViewIfNeeded();
  const ready = await atRest(page);
  await send(page).tap(WAIT);
  await says(page, /^Recorded .*The agent has not received it yet\.$/);
  expect(await places(page)).toEqual(ready);
  expect(ready.map(([, , , ...size]) => size)).toEqual(
    before.map(([, , , ...size]) => size),
  );
  expect(await hasFocus(page)).toBe(true);
  expect(await send(page).textContent()).toBe("Answered “Left”");
  expect(await storedAnswers(askId)).toEqual(["o2"]);
  // What came of it is in sight although the card is longer than the phone.
  expect(await note(page).textContent()).toMatch(
    /^Recorded .+ To change it, choose another option\.$/,
  );
  const box = await note(page).boundingBox();
  expect(box?.y).toBeGreaterThanOrEqual(0);
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThan(844);

  // A change names what is known of the first answer, and keeps it.
  await page
    .getByText("No other question, issue or pull request depends on it.")
    .waitFor(WAIT);
  await option(page, "Right").tap(WAIT);
  expect(await send(page).textContent()).toBe("Change to “Right”");
  await send(page).tap(WAIT);
  await page.getByRole("button", { name: "Answered “Right”" }).waitFor(WAIT);
  expect(await storedAnswers(askId)).toEqual(["o2", "o1"]);
}, 60_000);

/** The Hub gets the next press, and its reply is lost with the connection. */
async function losesReply(page: Page, context: BrowserContext) {
  const { promise: recorded, resolve } = Promise.withResolvers<void>();
  let cut = true;
  await page.route("**/decisions/answer", async (route) => {
    if (!cut) return route.fallback();
    cut = false;
    // The connection goes first, or a read of the page could still find the
    // answer that the Hub just recorded.
    await context.setOffline(true);
    await pressAnswer(
      opened.hub,
      await pageOf(opened),
      JSON.parse(route.request().postData() ?? "{}").payload,
    );
    resolve();
    await route.abort("connectionreset");
  });
  // The page counts the press as lost at once, maybe before the Hub has it.
  return { recorded };
}

test("without a connection nothing is sent, and a lost reply is sent again once", async () => {
  const { askId } = card(2);
  await using visited = await visit(LOW_PHONE, `/${askId}`);
  const { page, context } = visited;
  await option(page, "Left").tap(WAIT);
  await context.setOffline(true);
  await send(page).tap(WAIT);
  await says(page, "No connection to Jig. Your answer was not sent.");
  // The words are in sight at the button, however long the card is.
  expect(await note(page).textContent()).toBe(
    "No connection to Jig. Your answer was not sent.",
  );
  for (const shown of [note(page), send(page)]) {
    const box = await shown.boundingBox();
    expect(box?.y).toBeGreaterThanOrEqual(0);
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(480);
  }
  expect(await storedAnswers(askId)).toEqual([]);
  await context.setOffline(false);

  await losesReply(page, context);
  await page.locator('[data-phase="live"]').first().waitFor(WAIT);
  await send(page).tap(WAIT);
  await says(
    page,
    /^Jig’s reply did not arrive, so your answer may be recorded/,
  );
  // The answer counts, so a press that cannot be sent does not deny it.
  await send(page).tap(WAIT);
  await says(
    page,
    "No connection to Jig. Your earlier answer may be recorded or not. Sending it again is safe.",
  );
  // Nor is it taken for the answer to a later press of another option.
  await option(page, "Right").tap(WAIT);
  await send(page).tap(WAIT);
  await says(page, /^No connection to Jig\. Your earlier answer may/);
  await context.setOffline(false);
  await says(
    page,
    /^You answered this today at .+ This press did not change your recorded answer\.$/,
  );
  await act(page, "See the answer that counts").tap(WAIT);
  await says(page, /^Recorded /);
  expect(await option(page, "Left").locator("input").isChecked()).toBe(true);
  expect(await storedAnswers(askId)).toEqual(["o2"]);

  const { recorded } = await losesReply(page, context);
  await option(page, "Right").tap(WAIT);
  await send(page).tap(WAIT);
  await says(page, /may be recorded or not/);
  await recorded;
  await context.setOffline(false);
  // The next read finds the answer, so nobody has to send it again.
  await says(page, /^Recorded /);
  expect(await storedAnswers(askId)).toEqual(["o2", "o1"]);
}, 90_000);

test("a protected question shows its options and has no button that answers", async () => {
  await using visited = await visit(DESKTOP, `/${card(4).askId}`);
  const { page } = visited;
  await says(page, /Tell the agent in your chat with it\.$/);
  expect(await option(page, "Left").count()).toBe(1);
  expect(await page.locator(".decision-card input").count()).toBe(0);
  expect(
    await page.locator(".decision-card .button").allTextContents(),
  ).toEqual(["Later", "Explain this"]);
  await act(page, "Explain this").click(WAIT);
  await says(
    page,
    /^Recorded: .+ protected\. Tell the agent in your chat with it\.$/,
  );
}, 60_000);

/** The page reads this card until it sends something, as a page does that has
 * not heard of a change yet. */
async function holdBack(page: Page, held: DecisionCard) {
  let holds = true;
  await page.route("**/decisions/*", async (route) => {
    if (!route.request().url().endsWith("/list")) holds = false;
    if (!holds) return route.fallback();
    const { id } = JSON.parse(route.request().postData() ?? "{}");
    await route.fulfill({
      json: {
        kind: "decision.list",
        v: 1,
        id: "held",
        replyTo: id,
        payload: {
          serverTimeMs: held.askedAtMs,
          waiting: [held],
          waitingInAll: 1,
          settled: [],
        },
      },
    });
  });
}

test("somebody else's answer counts, and the late one is not recorded", async () => {
  const { askId } = card(3);
  await bobsPage(opened);
  await askBobToo(opened, agents.lead.topicId, askId);
  const alice = await pageOf(opened);
  const now = await cardOf(opened.hub, alice, askId);
  const first = await pressAnswer(opened.hub, alice, answerTo(now));
  expect(first.status).toBe(200);

  await using bob = await visit(PHONE, `/${askId}`, asBob, now);
  await option(bob.page, "Left").tap(WAIT);
  const before = await places(bob.page);
  await send(bob.page).tap(WAIT);
  await says(
    bob.page,
    /^.+ answered this today\. Your answer was not recorded\.$/,
  );
  expect((await places(bob.page)).map(([, , , ...size]) => size)).toEqual(
    before.map(([, , , ...size]) => size),
  );
  expect(await storedAnswers(askId)).toEqual(["o1"]);
  await act(bob.page, "See the answer that counts").tap(WAIT);
  await bob.page
    .getByRole("button", { name: "Answered “Right”" })
    .waitFor(WAIT);
}, 60_000);

test("the longest words of one event fit their room on the narrowest phone", async () => {
  const name = "Maximiliane Alexandrowna Featherstonehaugh";
  const narrow = { ...PHONE, viewport: { width: 360, height: 780 } };
  await using visited = await visit(narrow, `/${card(5).askId}`);
  const { page } = visited;
  await says(page, "Waits for your answer.");
  const heights = () =>
    page
      .locator(".decision-card :is(.decision-status, .decision-note)")
      .evaluateAll((nodes) =>
        nodes.map((node) => node.getBoundingClientRect().height),
      );
  const before = await heights();
  expect(before).toHaveLength(2);
  const first = firstWords(name, "on Dec 28");
  for (const words of [
    `${first} Your words were not recorded. Send them again if you still want to.`,
    unknownAfterAnswer(name),
  ]) {
    await page
      .locator(".decision-card :is(.decision-status, .decision-note)")
      .evaluateAll((nodes, text) => {
        for (const node of nodes) node.textContent = text;
      }, words);
    expect(await heights()).toEqual(before);
  }
}, 60_000);

test("a list that the Hub can't give is not called empty", async () => {
  await using visited = await visit(DESKTOP);
  const { page } = visited;
  const failed = page.getByText("Jig could not read the agents’ questions");
  await page.locator(".inbox-row").first().waitFor(WAIT);
  expect(await failed.count()).toBe(0);
  await page.route("**/decisions/list", (route) =>
    route.fulfill({ status: 500, body: "" }),
  );
  await page.reload(WAIT);
  await failed.waitFor(WAIT);
  expect(await page.getByText("Not covered yet.").count()).toBe(0);
}, 60_000);

test("an answer to an older version is refused, and both versions stand side by side", async () => {
  const read = card(5);
  const { askId } = read;
  const other = card(0);
  await opened.change(`INSERT INTO ask_revision (p,ask_id,revision,content_digest,text_object,asked_ms)
    SELECT p,'${askId}',2,content_digest,text_object,asked_ms FROM ask_revision
    WHERE ask_id='${other.askId}'`);
  await opened.change(
    `UPDATE ask SET revision=2,content_digest='${other.digest}' WHERE ask_id='${askId}'`,
  );
  await using visited = await visit(DESKTOP, `/${askId}`, undefined, read);
  const { page } = visited;
  await option(page, "Left").click(WAIT);
  await send(page).click(WAIT);
  await says(page, "This question now cites version 2. You read version 1.");
  const columns = page.locator(".decision-versions > div");
  expect(await columns.nth(0).textContent()).toContain(
    "Which way for Version?",
  );
  expect(await columns.nth(1).textContent()).toContain("Which way for Touch?");
  expect(await storedAnswers(askId)).toEqual([]);
  await act(page, "Read version 2").click(WAIT);
  await page
    .locator(".decision-card h2", { hasText: "Which way for Touch?" })
    .waitFor(WAIT);
}, 60_000);

test("a question put aside leaves the list of this person alone", async () => {
  const { askId } = card(6);
  await using visited = await visit(DESKTOP, `/${askId}`);
  const { page } = visited;
  const row = page.locator(`[data-focus="${askId}"]`);
  await row.waitFor(WAIT);
  await act(page, "Later").click(WAIT);
  await says(page, /^Put aside until .+\. Only you see that\.$/);
  const aside = page.locator("section", {
    has: page.getByRole("heading", { name: "Put aside by you · 1" }),
  });
  await aside.locator(`[data-focus="${askId}"]`).waitFor(WAIT);
  await act(page, "Bring it back").click(WAIT);
  await says(page, "Waits for your answer.");
  await aside.waitFor({ state: "detached", ...WAIT });
  await row.waitFor(WAIT);
}, 60_000);

test("words written before somebody's answer are kept, and a second press sends them", async () => {
  const { topicId, asked: others } = await asked(
    opened.hub,
    agents.agent,
    await newTopic(opened.hub, agents.agent),
    [question("Words")],
  );
  const [{ askId } = { askId: "" }] = others;
  await askBobToo(opened, topicId, askId);
  const alice = await pageOf(opened);
  const now = await cardOf(opened.hub, alice, askId);
  await using bob = await visit(DESKTOP, `/${askId}`, asBob, now);
  const { page } = bob;
  await page.getByText("In your own words").click(WAIT);
  const words = page.locator(".decision-words textarea");
  await words.fill("Neither of them.", WAIT);
  const first = await pressAnswer(opened.hub, alice, answerTo(now));
  expect(first.status).toBe(200);
  await act(page, "Send your words").click(WAIT);
  await says(
    page,
    /^.+ answered this today\. .+ Your words were not recorded\. Send them again if you still want to\.$/,
  );
  expect(await words.inputValue()).toBe("Neither of them.");
  expect(await opened.rows("entry_comment", `entry_id='${askId}'`)).toEqual([]);
  await act(page, "Send your words").click(WAIT);
  await says(
    page,
    /Your words are recorded for the agent\. The answer stands\.$/,
  );
  expect(await words.inputValue()).toBe("");
  expect(
    await opened.rows("entry_comment", `entry_id='${askId}'`),
  ).toHaveLength(1);
}, 60_000);

test("more than fifty questions all stand in the list, also when nobody can tell what was put aside", async () => {
  const { hub } = opened;
  let lead = await newTopic(hub, agents.agent, { title: "Many" });
  for (let batch = 0; batch < 11; batch += 1)
    lead = await asked(
      hub,
      agents.agent,
      lead,
      [1, 2, 3, 4, 5].map((one) => question(`Q${one}`)),
    );
  await using visited = await visit(DESKTOP);
  const { page } = visited;
  const rows = page.locator(".inbox-row", { hasText: "Many" });
  await rows.nth(54).waitFor(WAIT);
  expect(await rows.count()).toBe(55);
  const says = page.getByText("Jig cannot read which questions you put aside");
  expect(await says.count()).toBe(0);
  writeFileSync(
    `${hub.config.databasePath}.topics`,
    "no database ".repeat(400),
  );
  await page.reload(WAIT);
  await says.waitFor(WAIT);
  expect(await rows.count()).toBe(55);
}, 60_000);

/** Alice's session reports the first answer of a topic of its own. */
async function toldInChat(id: string) {
  const found = await askedAlice(opened, [question(id)]);
  const [asking] = found.cards;
  if (!asking) throw new Error("no card");
  const tell = async () => {
    const { status: told } = await report(opened.hub, found.agent, found.lead, {
      quote: `Take the right one for ${id}.\nThe left one hides the switch.`,
    });
    expect(told).toBe(200);
  };
  return { askId: asking.askId, asking, tell };
}
const PICS = process.env.PICS;
const picture = async (page: Page, name: string) => {
  if (PICS)
    await page.screenshot({ path: `${PICS}/${name}.png`, fullPage: true });
};
/** Whether the page is wider than its window. */
const overflows = (page: Page) =>
  page.locator("html").evaluate((node) => node.scrollWidth > node.clientWidth);

test.each([
  ["phone", PHONE],
  ["desktop", DESKTOP],
] as const)(
  "an answer from the chat is shown as reported on a %s, and one press changes it",
  async (name, size) => {
    const { askId, tell } = await toldInChat(name);
    await tell();
    await using visited = await visit(size, `/${askId}`);
    const { page } = visited;
    await says(
      page,
      /^Reported by the agent today at \d\d:\d\d, from your chat with it\.$/,
    );
    const quote = page.locator(".decision-quote");
    expect(await quote.locator("blockquote").textContent()).toBe(
      `Take the right one for ${name}.\nThe left one hides the switch.`,
    );
    expect(await quote.locator("p").textContent()).toBe(
      "The quote comes from the agent. Jig did not see the message itself.",
    );
    expect(await send(page).textContent()).toBe("Reported “Right”");
    expect(await option(page, "Right").locator("input").isChecked()).toBe(true);
    const all = await page.locator(".decision-card").textContent();
    expect(all).not.toMatch(/You answered|Recorded|\bHub\b/);
    expect(await overflows(page)).toBe(false);
    const stage = page.locator('.inbox-stage[data-stage="Reported"]');
    if (name === "desktop") await stage.first().waitFor(WAIT);
    await picture(page, `reported-${name}`);

    await option(page, "Left").click(WAIT);
    expect(await send(page).textContent()).toBe("Change to “Left”");
    await send(page).click(WAIT);
    await says(page, /^Recorded .*The agent has not received it yet\.$/);
    await quote.waitFor({ state: "detached", ...WAIT });
    expect(await storedAnswers(askId)).toEqual(["o1", "o2"]);
  },
  60_000,
);

test("a press that the report was faster than is not recorded, and one more press changes it", async () => {
  const { askId, asking, tell } = await toldInChat("Once");
  await using visited = await visit(PHONE, `/${askId}`, undefined, asking);
  const { page } = visited;
  await option(page, "Left").tap(WAIT);
  await tell();
  const before = await places(page);
  await send(page).tap(WAIT);
  await says(
    page,
    /^“Right” was reported by the agent .+ Your answer was not recorded\. Press again to change it\.$/,
  );
  expect((await places(page)).map(([, , , ...size]) => size)).toEqual(
    before.map(([, , , ...size]) => size),
  );
  expect(await storedAnswers(askId)).toEqual(["o1"]);
  expect(await send(page).textContent()).toBe("Change to “Left”");
  await picture(page, "faster-phone");
  await send(page).tap(WAIT);
  await says(page, /^Recorded /);
  expect(await storedAnswers(askId)).toEqual(["o1", "o2"]);
}, 60_000);

test("a colleague sees whose answer was reported, and no word of the message", async () => {
  const { askId, tell } = await toldInChat("Shared");
  await tell();
  const [{ topic_id: topicId } = {}] = await opened.rows(
    "ask",
    `ask_id='${askId}'`,
  );
  await bobsPage(opened);
  await askBobToo(opened, String(topicId), askId);
  await using bob = await visit(DESKTOP, `/${askId}`, asBob);
  await says(bob.page, /^Reported by the agent today, as the answer of .+\.$/);
  expect(await bob.page.locator(".decision-quote").count()).toBe(0);
  expect(await bob.page.locator("body").textContent()).not.toContain(
    "hides the switch",
  );
  await picture(bob.page, "colleague-desktop");
}, 60_000);
