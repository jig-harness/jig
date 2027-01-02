// Scope: the page of topics in Chromium, against a whole Hub: from the menu to
// a topic, one of its settled questions and back, by touch on a phone and by
// key beside the list; what a member who may not lead never gets; what is not
// here, or was cut short; words that look like markup, or run from right to
// left; what comes while the page is open, and what is read out; and archiving,
// here or on another device, which takes the open questions from the Inbox and
// gives them back.
import { strict as assert } from "node:assert";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "playwright-core";
import { loadRelay } from "../../packages/hub/src/program/artifacts.ts";
import { buildPackage } from "./build-package.ts";
import {
  forwardAsAlice,
  launchOptions,
  routeAsAlice,
} from "./dashboard-browser-fixture.ts";
import { says } from "./dashboard-decision-card.ts";
import {
  answerTo,
  askedAlice,
  bobsPage,
  cardOf,
  numberOf,
  press,
  pressAnswer,
  principalOfBob,
} from "./hub-decision-fixture.ts";
import { enrollmentScratch, ORIGIN } from "./hub-enrollment-fixture.ts";
import {
  asBob,
  asked,
  type Lead,
  led,
  newTopic,
  openTopicHub,
  question,
  send,
  type TopicHub,
} from "./hub-topic-write-fixture.ts";

const ROOT = join(import.meta.dirname, "../..");
const WAIT = { timeout: 15_000 };
const PHONE = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
};
const DESKTOP = { viewport: { width: 1280, height: 800 } };
const ABSENT =
  "This is not here. Either it does not exist, or it is not shared with you.";
const ISSUE = "https://github.com/sample/widgets/issues/7";
/** Markup and links with a script, which stay the characters they are. */
const hostile = (where: string) =>
  `<img src=x onerror="document.title='${where}'"> [open](javascript:alert(1)) ${ISSUE}`;
const QUESTION = `${hostile("question")} ?`;

const scratches: ReturnType<typeof enrollmentScratch>[] = [];
const scratch = () => {
  const made = enrollmentScratch();
  scratches.push(made);
  return made;
};
let browser: Browser;
let opened: TopicHub;
let alice: Awaited<ReturnType<typeof askedAlice>>;
let lead: Lead;
let keys = 0;

/** What the leading agent writes. */
async function written(act: "brief" | "journal", words: object) {
  keys += 1;
  // A person's answer changes the topic too.
  const { topicId } = lead;
  const read = await send<Lead>(opened.hub, alice.agent, "topic.read", {
    view: "brief",
    topicId,
  });
  lead = { ...lead, revision: read.payload.revision };
  const { status, payload } = await send<Lead>(
    opened.hub,
    alice.agent,
    "topic.write",
    { act, ...led(lead), ...words, idempotencyKey: `${act}-${keys}` },
  );
  assert.equal(status, 200, JSON.stringify(payload));
  lead = { ...lead, ...payload };
}

beforeAll(async () => {
  const built = scratch();
  const dir = join(built.directory, "relay");
  const { digest } = await buildPackage(ROOT, "packages/app", dir);
  const relay = loadRelay(dir, digest);
  opened = await openTopicHub("SQLite", scratch(), { relay });
  const plain = question("Strange");
  const { call, ...wording } = plain.wording;
  const strange = {
    ...plain,
    wording: { ...wording, call: { ...call, question: QUESTION } },
  };

  alice = await askedAlice(opened, [question("Shelf"), question("Name")]);
  lead = alice.lead;
  const { hub } = opened;
  const more = await send<Lead & { asked: { askId: string }[] }>(
    hub,
    alice.agent,
    "decision.ask",
    { ...led(lead), questions: [strange], idempotencyKey: "strange" },
  );
  assert.equal(more.status, 200, JSON.stringify(more.payload));
  lead = { ...lead, ...more.payload };
  const [, , third] = [...alice.lead.asked, ...more.payload.asked];
  assert(alice.cards[0] && third);
  for (const askId of [alice.cards[0].askId, third.askId]) {
    const card = await cardOf(hub, alice.page, askId);
    const pressed = await pressAnswer(hub, alice.page, answerTo(card, "o2"));
    assert.equal(pressed.status, 200);
  }
  await written("brief", {
    brief: {
      nextAct: hostile("brief"),
      owed: "The numbers of last week",
      running: "",
      cautions: "",
    },
  });
  for (let entry = 1; entry <= 24; entry += 1)
    await written("journal", { text: `Entry ${entry}` });
  await written("journal", { text: hostile("journal") });
  await bobsPage(opened);
  await opened.change(
    `INSERT INTO topic_member (p,principal,topic_id,role) VALUES ('work','${await numberOf(opened, principalOfBob)}','${lead.topicId}','member')`,
  );
  browser = await chromium.launch(launchOptions());
}, 90_000);
afterAll(async () => {
  await browser?.close();
  await opened?.[Symbol.asyncDispose]();
  for (const made of scratches) made[Symbol.dispose]();
}, 30_000);

/** The dashboard as this person sees it, with every reply about topics. */
async function visit(
  options: object,
  hash: string,
  who?: Readonly<Record<string, string>>,
) {
  const context = await browser.newContext({
    serviceWorkers: "block",
    ...options,
  });
  const page = await context.newPage();
  await routeAsAlice(page, opened.hub, who);
  const replies: string[] = [];
  page.on("response", (response) => {
    if (response.url().includes("/feed/topics/"))
      void response.text().then(
        (text) => replies.push(text),
        () => undefined,
      );
  });
  await page.goto(`${ORIGIN}/${hash}`, {
    waitUntil: "domcontentloaded",
    ...WAIT,
  });
  return {
    page,
    replies,
    async [Symbol.asyncDispose]() {
      await page.unrouteAll({ behavior: "ignoreErrors" });
      await context.close();
    },
  };
}
const panel = (page: Page) => page.locator(".work-detail");
const inPanel = (page: Page, text: string) =>
  panel(page).getByText(text, { exact: true }).first().waitFor(WAIT);
const heading = (page: Page, name: string | RegExp) =>
  panel(page).getByRole("heading", { name }).waitFor(WAIT);
const focused = (page: Page) =>
  page
    .locator("body")
    .evaluate(
      (body) =>
        body.ownerDocument.activeElement?.getAttribute("data-focus") ?? null,
    );
const at = (topicId: string, number?: number) =>
  `#topics/${topicId}${number ? `/D${number}` : ""}`;

/** Reads the settled question about the shelf, which stands open. */
async function readsAnswer(page: Page) {
  await heading(page, "Which way for Shelf?");
  const status = panel(page).locator(".decision-status");
  await status
    .filter({ hasText: "You answered “Left” today at" })
    .waitFor(WAIT);
  expect(await status.textContent()).toEndWith(", in Jig.");
  const chosen = panel(page).locator(".topic-chosen");
  expect(await chosen.locator("strong").allTextContents()).toEqual(["Left"]);
}

test("by touch, from the menu to a settled question and back", async () => {
  await using visited = await visit(PHONE, "#work");
  const { page } = visited;
  await page.locator(".relay-nav").getByRole("link", { name: "Topics" }).tap();
  const row = page.getByRole("link", { name: "Where the shelf goes" });
  await row.tap(WAIT);
  await heading(page, "Where the shelf goes");
  expect(new URL(page.url()).hash).toBe(at(lead.topicId));
  await inPanel(page, "The numbers of last week");
  await inPanel(page, "Entry 24");
  await heading(page, "Waits for an answer · 1");
  await heading(page, "Settled · 2");
  // A page of the journal holds twenty entries.
  expect(await panel(page).getByText("Entry 5", { exact: true }).count()).toBe(
    0,
  );
  await panel(page).getByRole("button", { name: "Show earlier entries" }).tap();
  await inPanel(page, "Entry 1");
  // That was the last page: the button is gone, and the reading goes on.
  expect(await page.locator(":focus").textContent()).toEndWith("Entry 5");
  await panel(page).getByRole("link", { name: "Which way for Shelf?" }).tap();
  await readsAnswer(page);
  expect(new URL(page.url()).hash).toBe(at(lead.topicId, 1));
  await panel(page)
    .getByRole("link", { name: /^← Where/ })
    .tap();
  await heading(page, "Where the shelf goes");
  expect(await focused(page)).toBe("D1");
  await panel(page).getByRole("link", { name: "← Topics" }).tap();
  await row.waitFor(WAIT);
  expect(await focused(page)).toBe(lead.topicId);
}, 60_000);

test("by key, from any page to a settled question and back", async () => {
  await using visited = await visit(DESKTOP, "#work");
  const { page } = visited;
  await page
    .locator(".relay-nav")
    .getByRole("link", { name: "Topics" })
    .waitFor(WAIT);
  await page.locator("body").press("g");
  await page.keyboard.press("t");
  // The first topic stands open beside the list.
  await heading(page, "Where the shelf goes");
  await page.keyboard.press("j");
  expect(await focused(page)).toBe(lead.topicId);
  await page.keyboard.press("Enter");

  // The topic is already drawn beside the list. Enter moves focus into it
  // when the new address is handled.
  const focus = page.locator(":focus");
  const topic = panel(page);
  const shelf = topic.locator('[data-focus="D1"]');
  await topic.and(focus).waitFor(WAIT);
  await shelf.waitFor(WAIT);
  for (const stop of [
    topic.locator(`.topic-brief a[href="${ISSUE}"]`),
    topic.locator('[data-focus="D2"]'),
    topic.locator('[data-focus="D3"]'),
    shelf,
  ]) {
    await page.keyboard.press("Tab");
    expect(await stop.and(focus).count()).toBe(1);
  }
  await page.keyboard.press("Enter");
  await readsAnswer(page);
  expect(await topic.and(focus).count()).toBe(1);
  await page.keyboard.press("Tab");
  expect(await focused(page)).toBe("close-detail");
  await page.keyboard.press("Enter");
  await heading(page, "Settled · 2");
  expect(await focused(page)).toBe("D1");
}, 60_000);

test("words that look like markup stay words, and only an issue is a link", async () => {
  await using visited = await visit(DESKTOP, at(lead.topicId));
  const { page } = visited;
  await heading(page, "Journal");
  const text = (await panel(page).textContent()) ?? "";
  for (const where of ["brief", "question", "journal"])
    expect(text).toContain(hostile(where));
  expect(await panel(page).locator("img, script").count()).toBe(0);
  const links = await panel(page)
    .locator("a")
    .evaluateAll((nodes) => nodes.map((node) => node.getAttribute("href")));
  expect(links.filter((href) => href === ISSUE)).toHaveLength(2);
  expect(
    links.filter((href) => href !== ISSUE && !href?.startsWith("#topics")),
  ).toEqual([]);
  await page.goto(`${ORIGIN}/${at(lead.topicId, 3)}`, WAIT);
  await heading(page, QUESTION);
  expect(await panel(page).locator("img, script").count()).toBe(0);
  expect(await page.title()).not.toMatch(/^(brief|question|journal)$/);
}, 60_000);

test("a member who may not lead gets no word of the journal", async () => {
  await using visited = await visit(DESKTOP, at(lead.topicId), asBob);
  const { page, replies } = visited;
  await heading(page, "Settled · 2");
  await inPanel(page, "The numbers of last week");
  expect(await panel(page).getByText("Journal").count()).toBe(0);
  expect(await panel(page).getByRole("button").count()).toBe(0);
  expect(replies.length).toBeGreaterThan(1);
  for (const reply of replies) expect(reply).not.toMatch(/journal|Entry/i);
}, 60_000);

test("what is not shared looks like what does not exist", async () => {
  const other = await newTopic(opened.hub, alice.agent, { title: "Alone" });
  const shown: string[] = [];
  for (const topicId of [other.topicId, `topic_${"0".repeat(32)}`]) {
    await using visited = await visit(PHONE, at(topicId), asBob);
    await inPanel(visited.page, ABSENT);
    shown.push(await panel(visited.page).innerHTML());
  }
  expect(shown[0]).toBe(shown[1]);
  await using visited = await visit(PHONE, at(other.topicId));
  await inPanel(
    visited.page,
    "Nothing stands here yet. The brief and the questions follow once an agent writes them.",
  );
}, 60_000);

test("an address that was cut short is not here", async () => {
  for (const cut of [lead.topicId.slice(0, -3), "topic_"]) {
    await using visited = await visit(DESKTOP, `#topics/${cut}`);
    const { page } = visited;
    await inPanel(page, ABSENT);
    await page
      .getByRole("link", { name: "Where the shelf goes" })
      .waitFor(WAIT);
  }
}, 60_000);

test.each(["/D4x", "/D1/extra", "/"])(
  "a question's address that was cut short or has extra parts is not here (%s)",
  async (suffix) => {
    await using visited = await visit(PHONE, `${at(lead.topicId)}${suffix}`);
    await inPanel(visited.page, ABSENT);
  },
  30_000,
);

test("a protected question says so in its topic, also in an archived one", async () => {
  const { hub } = opened;
  const topic = await newTopic(hub, alice.agent, { title: "Guarded" });
  await asked(hub, alice.agent, topic, [question("Merge", { act: "Merge" })]);
  await using visited = await visit(PHONE, at(topic.topicId));
  const { page } = visited;
  const stage = panel(page).locator(".topic-row .inbox-stage");
  await heading(page, "Waits for an answer · 1");
  expect(await stage.allTextContents()).toEqual(["Protected"]);
  await panel(page).getByRole("button", { name: "Archive" }).tap();
  await heading(page, "Left open · 1");
  expect(await stage.allTextContents()).toEqual(["Protected"]);
}, 60_000);

test("a question says so when its topic is archived on another device", async () => {
  const { hub } = opened;
  const topic = await newTopic(hub, alice.agent, { title: "Put away" });
  await asked(hub, alice.agent, topic, [question("Away")]);
  await using visited = await visit(PHONE, at(topic.topicId, 1));
  const { page } = visited;
  const later = panel(page).getByRole("button", { name: "Later" });
  await later.waitFor(WAIT);
  const { status } = await press(hub, alice.page, "topic.archive", {
    topicId: topic.topicId,
    archived: true,
    idempotencyKey: "put-away",
  });
  assert.equal(status, 200);
  // The refusal makes the page look again, as it does twice a minute.
  await later.tap();
  await panel(page)
    .locator(".decision-status")
    .filter({ hasText: "This topic is archived." })
    .waitFor(WAIT);
  expect(await panel(page).getByText("does not exist").count()).toBe(0);
  await heading(page, "Which way for Away?");
  // The button that was pressed is gone, and the focus is still in the topic.
  expect(
    await page
      .locator(":focus")
      .evaluate((node) => node.closest(".work-detail") !== null),
  ).toBe(true);
}, 60_000);

test("what comes while the page is open waits and moves nothing", async () => {
  await using visited = await visit(DESKTOP, at(lead.topicId));
  const { page } = visited;
  await heading(page, "Journal");
  // It is there before the news, so that a screen reader says them.
  expect(await panel(page).locator(".topic-news[role=status]").count()).toBe(1);
  await written("journal", { text: "Just now" });
  // Opening a question and coming back asks the Hub again.
  await panel(page).getByRole("link", { name: "Which way for Shelf?" }).click();
  await readsAnswer(page);
  await page.goBack();
  await heading(page, "Journal");
  const top = () =>
    panel(page)
      .locator("h3")
      .evaluateAll((nodes) =>
        nodes.map((node) => node.getBoundingClientRect().y),
      );
  const before = await top();
  const news = page.getByRole("button", {
    name: "This topic changed. Show it",
  });
  const isThere = await panel(page).getByText("Just now").count();
  if (!isThere) {
    await news.waitFor(WAIT);
    expect(await top()).toEqual(before);
    await news.click();
  }
  await inPanel(page, "Just now");
  expect(await news.count()).toBe(0);
}, 60_000);

test("entries that do not come are missed aloud, and the same button brings them", async () => {
  await using visited = await visit(PHONE, at(lead.topicId));
  const { page } = visited;
  await heading(page, "Journal");
  const button = panel(page).getByRole("button", {
    name: "Show earlier entries",
  });
  const isNext = (body: string | null) => body?.includes('"more"') ?? false;
  await page.route("**/feed/topics/page", (route) =>
    isNext(route.request().postData()) ? route.abort() : route.fallback(),
  );
  const said = panel(page).getByRole("alert");
  expect(await said.count()).toBe(0);
  await button.tap(WAIT);
  await said.waitFor(WAIT);
  expect(await said.textContent()).toBe(
    "The rest could not be loaded. Try again.",
  );
  await page.unroute("**/feed/topics/page");
  expect(await panel(page).getByText("Entry 1", { exact: true }).count()).toBe(
    0,
  );
  await button.tap(WAIT);
  await inPanel(page, "Entry 1");
  expect(await said.count()).toBe(0);
}, 60_000);

test("an archived topic asks nothing until its owner takes it back", async () => {
  await using visited = await visit(DESKTOP, at(lead.topicId));
  const { page } = visited;
  const inbox = page.locator(".relay-nav .count.inbox");
  await inbox.filter({ hasText: "1 item waiting" }).waitFor(WAIT);
  const archive = panel(page).getByRole("button", { name: "Archive" });
  await archive.waitFor(WAIT);
  // It stands below all that the topic holds.
  expect(
    await panel(page).evaluate(
      (node) => node.lastElementChild?.querySelector("button")?.textContent,
    ),
  ).toBe("Archive");
  // What came of a press is read out where it is pressed.
  const said = panel(page).locator(".topic-foot [role=status]");
  expect(await said.textContent()).toBe("");
  await page.route("**/topics/archive", (route) => route.abort(), { times: 1 });
  await archive.click();
  await said.filter({ hasText: "may be recorded or not" }).waitFor(WAIT);
  await archive.click();
  await panel(page).getByText("This topic is archived.").waitFor(WAIT);
  expect(await focused(page)).toBe("archiving");
  const listed = () =>
    page.waitForResponse(
      (response) => response.url().endsWith("/decisions/list"),
      WAIT,
    );
  await page.goto(`${ORIGIN}/#inbox`, WAIT);
  await Promise.all([
    listed().then((reply) => reply.finished()),
    page.reload(WAIT),
  ]);
  await page.getByRole("heading", { name: /^Waits for you/ }).waitFor(WAIT);
  expect(await page.locator(".inbox-row").count()).toBe(0);
  await page.goto(`${ORIGIN}/#topics?show=archived`, WAIT);
  await page.getByRole("link", { name: "Where the shelf goes" }).click(WAIT);
  await panel(page).getByRole("button", { name: "Take it back" }).click(WAIT);
  await panel(page).getByRole("button", { name: "Archive" }).waitFor(WAIT);
  await page.goto(`${ORIGIN}/#inbox`, WAIT);
  await page.reload(WAIT);
  await page.locator(".inbox-row").first().waitFor(WAIT);
}, 60_000);

test("an entry from a newer Hub is said on the page, and nobody can answer", async () => {
  const { hub } = opened;
  const topic = await newTopic(hub, alice.agent, { title: "After going back" });
  const { topicId } = topic;
  const more = await asked(hub, alice.agent, topic, [question("Held")]);
  const revision = more.revision + 1;
  await opened.changeNow(
    `INSERT INTO event_record (p,family,entity,revision,binding,occurred_ms,body)
      VALUES ('work','topic-event','${topicId}',${revision},'${topicId}',0,'{"open":"stored","what":"question-held","version":1}')`,
  );
  await opened.changeNow(
    `UPDATE topic SET seq=${revision} WHERE topic_id='${topicId}'`,
  );
  await using visited = await visit(PHONE, at(topicId));
  const { page } = visited;
  const notice = panel(page).getByText("Something was left out here.");
  await notice.filter({ hasText: "you can answer as usual" }).waitFor(WAIT);
  // The same entry without its mark.
  await opened.changeNow(
    `UPDATE event_record SET body='{"what":"question-held","version":1}'
      WHERE family='topic-event' AND entity='${topicId}' AND revision=${revision}`,
  );
  await page.reload();
  await notice.filter({ hasText: "takes no answer" }).waitFor(WAIT);
  await panel(page)
    .getByRole("link", { name: "Which way for Held?" })
    .click(WAIT);
  const status = panel(page).locator(".decision-status");
  await status.filter({ hasText: "takes no answer here until" }).waitFor(WAIT);
  expect(await panel(page).getByRole("radio").count()).toBe(0);
  expect(await page.locator("html").evaluate((node) => node.scrollWidth)).toBe(
    PHONE.viewport.width,
  );
}, 60_000);

test("a word without a break makes no page wider than the phone", async () => {
  const { hub } = opened;
  const title = "Unbroken".repeat(13);
  const topic = await newTopic(hub, alice.agent, { title });
  const long = await asked(hub, alice.agent, topic, [question("Unbroken")]);
  assert(long.asked[0]);
  const card = await cardOf(hub, alice.page, long.asked[0].askId);
  await pressAnswer(hub, alice.page, answerTo(card));
  const names = [title, "Which way for Unbroken?"];
  for (const [number, name] of names.entries()) {
    await using visited = await visit(PHONE, at(topic.topicId, number));
    await heading(visited.page, name);
    expect(
      await visited.page.locator("html").evaluate((node) => node.scrollWidth),
    ).toBe(PHONE.viewport.width);
  }
}, 60_000);

test("a title and a question run in the direction of their words", async () => {
  const { hub } = opened;
  const title = "דוח 3 (טיוטה)!";
  const topic = await newTopic(hub, alice.agent, { title });
  const ask = question("Hebrew");
  const words = "עמוד אחד או שניים (2)?";
  const { wording } = ask;
  const turned = {
    ...ask,
    wording: { ...wording, call: { ...wording.call, question: words } },
  };
  const { asked: made } = await asked(hub, alice.agent, topic, [turned]);
  await using visited = await visit(DESKTOP, at(topic.topicId));
  const { page } = visited;
  const reads = async (what: string, name: string) => {
    const place = page.locator(what).filter({ hasText: name }).first();
    await place.waitFor(WAIT);
    // The last character of such a line stands left of its first one.
    expect(
      await place.evaluate((node) => {
        const page = node.ownerDocument;
        // 4 = the text nodes only.
        const text = page.createTreeWalker(node, 4).nextNode();
        const x = (from: number) => {
          const range = page.createRange();
          if (text) {
            range.setStart(text, from);
            range.setEnd(text, from + 1);
          }
          return range.getBoundingClientRect().x;
        };
        return x((text?.textContent?.length ?? 0) - 1) < x(0);
      }),
    ).toBe(true);
  };
  await reads(".topic-head h2", title);
  await reads(".inbox-row .record-title", title);
  await reads(".topic-question", words);
  assert(made[0]);
  const card = await cardOf(hub, alice.page, made[0].askId);
  await pressAnswer(hub, alice.page, answerTo(card));
  await page.goto(`${ORIGIN}/${at(topic.topicId, 1)}`, WAIT);
  await reads(".detail-back bdi", title);
  await page.reload(WAIT);
  await reads(".work-detail .eyebrow bdi", title);
  await reads(".work-detail h2", words);
}, 60_000);

// These wait half a minute for the page's own next read, so they wait together.
test.concurrent("a read that fails is said, and beside what stands there it moves nothing", async () => {
  await using visited = await visit(DESKTOP, at(lead.topicId));
  const { page } = visited;
  await heading(page, "Journal");
  const places = () =>
    panel(page)
      .locator("h2, h3, a, .button")
      .evaluateAll((nodes) =>
        nodes.map((node) => node.getBoundingClientRect().y),
      );
  const before = await places();
  const fail = "**/feed/topics/page";
  await page.route(fail, (route) => route.fulfill({ status: 500, body: "" }));
  await panel(page)
    .getByText("This may be old. Jig could not read it again just now.")
    .waitFor({ timeout: 45_000 });
  expect(await places()).toEqual(before);
  await page.reload(WAIT);
  await inPanel(
    page,
    "Jig could not read this just now. This page tries again by itself.",
  );
  await page.unroute(fail);
  await page.reload(WAIT);
  await heading(page, "Journal");
}, 90_000);

test.concurrent("an open question says when a read may be old without moving its controls", async () => {
  const { hub } = opened;
  const topic = await newTopic(hub, alice.agent, { title: "Read again" });
  await asked(hub, alice.agent, topic, [question("Again")]);
  await using visited = await visit(PHONE, at(topic.topicId, 1));
  const { page } = visited;
  await panel(page).getByText("In your own words").tap(WAIT);
  const words = panel(page).locator(".decision-words textarea");
  await words.fill("Half a thought");
  const places = () =>
    panel(page)
      .locator("h2, button, summary, textarea")
      .evaluateAll((nodes) =>
        nodes.map((node) => {
          const { x, y, width, height } = node.getBoundingClientRect();
          return [x, y, width, height];
        }),
      );
  const before = await places();
  const old = panel(page)
    .getByRole("status")
    .filter({ hasText: "This may be old." });
  expect(await old.count()).toBe(0);
  const fail = "**/feed/topics/question";
  const retried = Promise.withResolvers<void>();
  let failedReads = 0;
  await page.route(fail, async (route) => {
    await route.abort("connectionreset");
    if (++failedReads === 2) retried.resolve();
  });
  await old.waitFor({ timeout: 48_000 });
  await retried.promise;
  expect(await old.isVisible()).toBe(true);
  expect(await places()).toEqual(before);
  expect(await words.inputValue()).toBe("Half a thought");
  expect(await words.evaluate((node) => node.matches(":focus"))).toBe(true);
  await page.unroute(fail);
  await old.waitFor({ state: "hidden", timeout: 45_000 });
  expect(await places()).toEqual(before);
}, 110_000);

test.concurrent.each([
  ["rate-limited", " and still lets a press through"],
  ["recovery-paused", ""],
] as const)(
  "a decision list that is %s leaves a visible notice%s",
  async (code) => {
    const { hub } = opened;
    const topic = await newTopic(hub, alice.agent, { title: "Read again" });
    await asked(hub, alice.agent, topic, [question("Again")]);
    await using visited = await visit(DESKTOP, at(topic.topicId, 1));
    const { page } = visited;
    const explain = panel(page).getByRole("button", { name: "Explain this" });
    await explain.waitFor(WAIT);
    const before = await explain.boundingBox();
    const askedAgain = Promise.withResolvers<void>();
    // After this answer the page stops at its next poll of the feed. So the poll
    // under way is answered only once the press is through.
    const pressed = Promise.withResolvers<void>();
    let polls = 0;
    let isHeld = false;
    await page.route("**/feed/changes", async (route) => {
      polls += 1;
      const answer = await forwardAsAlice(route, hub);
      const body = Buffer.from(await answer.arrayBuffer());
      if (isHeld) await pressed.promise;
      polls -= 1;
      const headers = Object.fromEntries(answer.headers);
      await route.fulfill({ status: answer.status, headers, body });
    });
    await page.route(
      "**/feed/decisions/list",
      async (route) => {
        const { id } = JSON.parse(route.request().postData() ?? "{}");
        while (polls === 0) await Bun.sleep(5);
        isHeld = true;
        await route.fulfill({
          status: code === "rate-limited" ? 429 : 503,
          json: {
            v: 1,
            id: "failed-read",
            kind: "error",
            replyTo: id,
            payload: { code, reason: "Try the read again.", retryMs: 60_000 },
          },
        });
        askedAgain.resolve();
      },
      { times: 1 },
    );
    await askedAgain.promise;
    // The question read succeeded. Only the decision list is out of date.
    const old = panel(page)
      .locator(".topic-card-old")
      .filter({ hasText: "This may be old." });
    await old.waitFor({ state: "attached", timeout: 10_000 });
    expect(await explain.boundingBox()).toEqual(before);
    if (code === "recovery-paused") {
      expect(await old.isVisible()).toBe(true);
    } else {
      await explain.click(WAIT);
      const status = panel(page).locator(".decision-status");
      await says(page, /Jig is busy|the agent is asked/);
      expect(await status.textContent()).toMatch(/the agent is asked/);
    }
    pressed.resolve();
  },
  65_000,
);

test("the list from an absent topic does not replace the list after navigation", async () => {
  const { hub } = opened;
  const title = "A topic that is still in use";
  await newTopic(hub, alice.agent, { title });
  const archived = await newTopic(hub, alice.agent, {
    title: "An archived topic",
  });
  expect(
    (
      await press(hub, alice.page, "topic.archive", {
        topicId: archived.topicId,
        archived: true,
        idempotencyKey: "archived-list-witness",
      })
    ).status,
  ).toBe(200);
  await using visited = await visit(DESKTOP, "#topics");
  const { page } = visited;
  await page.getByRole("link", { name: title }).waitFor(WAIT);
  const fallback = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const finished = Promise.withResolvers<void>();
  let currentReads = 0;
  await page.route("**/feed/topics/list", async (route) => {
    const { payload } = JSON.parse(route.request().postData() ?? "{}");
    if (payload.archived || ++currentReads !== 2) return route.fallback();
    const response = await forwardAsAlice(route, hub);
    fallback.resolve();
    await release.promise;
    try {
      await route.fulfill({ json: await response.json() });
    } catch (error) {
      // The browser can close the request as it moves to the next page.
      if (page.isClosed()) throw error;
    } finally {
      finished.resolve();
    }
  });
  try {
    await page.goto(`${ORIGIN}/#topics/topic_${"0".repeat(32)}`, WAIT);
    await fallback.promise;
    await page.goto(`${ORIGIN}/#topics?show=archived`, WAIT);
    await page.getByRole("link", { name: "An archived topic" }).waitFor(WAIT);
  } finally {
    release.resolve();
  }
  await finished.promise;
  await page.locator("body").evaluate(
    (body) =>
      new Promise<void>((shown) => {
        const view = body.ownerDocument.defaultView;
        view?.requestAnimationFrame(() =>
          view.requestAnimationFrame(() => shown()),
        );
      }),
  );
  expect(await page.getByRole("link", { name: title }).count()).toBe(0);
}, 30_000);

test("an opposite archive press keeps the earlier uncertainty and records the current choice", async () => {
  const { hub } = opened;
  const topic = await newTopic(hub, alice.agent, { title: "Back once more" });
  await using visited = await visit(DESKTOP, at(topic.topicId));
  const { page } = visited;
  const archive = panel(page).getByRole("button", {
    name: "Archive",
    exact: true,
  });
  const restore = panel(page).getByRole("button", {
    name: "Take it back",
    exact: true,
  });
  const said = panel(page).locator(".topic-foot [role=status]");
  const wrote = Promise.withResolvers<void>();
  const lose = Promise.withResolvers<void>();
  await page.route(
    "**/topics/archive",
    async (route) => {
      try {
        expect((await forwardAsAlice(route, hub)).ok).toBe(true);
        wrote.resolve();
        await lose.promise;
        await route.abort("connectionreset");
      } catch (error) {
        wrote.reject(error);
        throw error;
      }
    },
    { times: 1 },
  );
  try {
    await archive.click(WAIT);
    await wrote.promise;
    // The topic changes under the held press. This read came before its
    // reply went missing, so the browser has no receipt yet.
    await page.goto(`${ORIGIN}/${at(topic.topicId)}?show=archived`, WAIT);
    await panel(page).getByText("This topic is archived.").waitFor(WAIT);
    await page.route("**/feed/topics/page", (route) =>
      route.abort("connectionreset"),
    );
  } finally {
    lose.resolve();
  }
  await said.filter({ hasText: "may be recorded or not" }).waitFor(WAIT);
  await restore.click(WAIT);
  await panel(page)
    .getByRole("button", { name: "Take it back", exact: true })
    .waitFor(WAIT);
  const [row] = await opened.rows("topic", `topic_id='${topic.topicId}'`);
  expect(row?.state).toBe("active");
  await said
    .filter({ hasText: "Your earlier press may be recorded or not." })
    .waitFor(WAIT);
  await page.unroute("**/feed/topics/page");
  await archive.waitFor(WAIT);
  await archive.click(WAIT);
  await restore.waitFor(WAIT);
  const [again] = await opened.rows("topic", `topic_id='${topic.topicId}'`);
  expect(again?.state).toBe("archived");
}, 60_000);
