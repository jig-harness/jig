// Scope: the tabs of the Inbox in Chromium, on a phone and beside an open
// item: opened by link, by key and by press, and what keeps its place.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Window } from "happy-dom";
import { type Browser, chromium, type Page } from "playwright-core";
import type { ViewerInboxItem } from "../../packages/protocol/src/contract/entry.ts";
import type { InboxMessage } from "../../packages/protocol/src/inbox-post.ts";
import { launchOptions } from "./dashboard-browser-fixture.ts";
import {
  change,
  geometry,
  holdAnswer,
  inboxPages,
  NOW,
} from "./dashboard-inbox-page.ts";
import { enrollmentScratch } from "./hub-enrollment-fixture.ts";

const DESKTOP = { viewport: { width: 1280, height: 800 } };
const PHONE = {
  viewport: { width: 390, height: 844 },
  hasTouch: true,
  isMobile: true,
};
const REPO = "example/app";

const item = (
  category: ViewerInboxItem["category"],
  inboxId: string,
  summary: string,
): ViewerInboxItem => ({
  inboxId,
  workId: `work-${inboxId}`,
  repoId: REPO,
  category,
  summary,
  createdAtMs: NOW - 3_600_000,
  occurrenceId: inboxId,
});
const DIGEST = `sha256:16b74bb8ddf6${"0".repeat(52)}`;
const asked = (inboxId: string, ageMs: number): ViewerInboxItem => ({
  ...item("needs-decision", inboxId, "An agent asks a question: #12"),
  createdAtMs: NOW - ageMs,
  questionDigest: DIGEST,
  decision: {
    occurrenceId: inboxId,
    questionDigest: DIGEST,
    receiver: `pickup@${REPO}#12`,
    destination: {
      kind: "issue",
      issueRef: {
        trackerInstanceId: "github.com",
        namespace: "1001",
        issueId: "12",
        issueKey: "12",
      },
    },
    key: "question-1",
    framingDigest: "16b74bb8ddf6",
    answerTo: "hub",
    framing: {
      schema: "parked-decision/v1",
      class: "product-decision",
      call: {
        id: "Q1",
        question: `Which format for ${inboxId}?`,
        options: [
          { id: "A", name: "CSV", summary: "Plain rows.", pay: ["No types."] },
          { id: "B", name: "JSON", summary: "Typed rows.", pay: ["Larger."] },
        ],
        recommended: "B",
        why: "Every reader opens it.",
      },
      steps: [],
      alreadyDone: "Read the exporter.",
    },
  },
});

const question = asked("question:format", 60_000);
const hold = item(
  "budget-exhausted",
  `hold:${"4".repeat(32)}`,
  "Follow-up held: PR #4 · Move the cache",
);
const away = item(
  "budget-exhausted",
  "away:issue:github.com:1:13:1",
  "Machine away with an unpublished result: #13 · Export report",
);
const pull = item(
  "merge-ready",
  "merge-ready:pull:github.com:1:18:abc",
  "Ready to merge: PR #18 · Add a theme",
);
/** In the order of the list. */
const ITEMS = [question, away, hold, pull];

const posted = (
  text: string,
  device: InboxMessage["device"],
  id: string,
): InboxMessage => ({
  messageId: `msg_${id.repeat(32)}`,
  repoId: REPO,
  workId: null,
  kind: "question",
  text,
  dueAtMs: null,
  frees: null,
  device,
  answerWhere: "in the chat",
  sender: "front:alice:40example.com",
  postedAtMs: NOW - 60_000,
  untrusted: true,
});

let scratch: ReturnType<typeof enrollmentScratch>;
let browser: Browser;
let pages: Awaited<ReturnType<typeof inboxPages>>;
beforeAll(async () => {
  scratch = enrollmentScratch();
  browser = await chromium.launch(launchOptions());
  pages = await inboxPages(browser, scratch.directory);
}, 30_000);
afterAll(async () => {
  await browser?.close();
  scratch?.[Symbol.dispose]();
});

const rows = (page: Page) =>
  page
    .locator(".inbox-row [data-focus]")
    .evaluateAll((nodes) =>
      nodes.map((node) => node.getAttribute("data-focus")),
    );
/** Waits until the page shows the tab and its address names it. */
async function at(
  page: Page,
  name: "All" | "Decisions" | "Tasks",
  inboxId?: string,
) {
  await page
    .locator(".inbox-tabs a[aria-current] .tab-label", { hasText: name })
    .waitFor({ timeout: 5_000 });
  const path = inboxId ? `#inbox/${encodeURIComponent(inboxId)}` : "#inbox";
  expect(new URL(page.url()).hash).toBe(
    name === "All" ? path : `${path}?tab=${name.toLowerCase()}`,
  );
}
const tab = (page: Page, name: string) =>
  page
    .getByRole("navigation", { name: "Kinds of items" })
    .getByRole("link", { name: new RegExp(`^${name}\\b`) });

test("each tab opens by link, by key and by press, and the Back button returns to it", async () => {
  const page = await pages.open("#inbox?tab=tasks", { items: ITEMS }, DESKTOP);
  await at(page, "Tasks");
  expect(await rows(page)).toEqual([away.inboxId]);
  // An address from before the tabs means all.
  await page.goto("https://inbox.example/#inbox");
  await at(page, "All");
  expect(await rows(page)).toEqual(ITEMS.map(({ inboxId }) => inboxId));

  await tab(page, "All").focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await at(page, "Decisions");
  expect(await rows(page)).toEqual([question.inboxId, hold.inboxId]);
  // The focus is still on the tab, so the next key goes on from there.
  expect(
    await tab(page, "Decisions").evaluate((node) => node.matches(":focus")),
  ).toBe(true);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await at(page, "Tasks");

  await tab(page, "All").click();
  await at(page, "All");
  await page.goBack();
  await at(page, "Tasks");
  expect(await rows(page)).toEqual([away.inboxId]);
  // The list's keys open a row under the same tab.
  await tab(page, "Decisions").click();
  await at(page, "Decisions");
  await page.keyboard.press("j");
  await page
    .locator(".work-detail h2", { hasText: "Release “Move the cache”?" })
    .waitFor({ timeout: 5_000 });
  await at(page, "Decisions", hold.inboxId);
  await page.close();
}, 20_000);

test("a screen reader hears each tab with what its number counts", async () => {
  const page = await pages.open("#inbox", { items: ITEMS }, DESKTOP);
  const names = page.getByRole("navigation", { name: "Kinds of items" });
  for (const name of [
    "All 4 items waiting",
    "Decisions 2 decisions waiting",
    "Tasks 1 task waiting",
  ])
    expect(await names.getByRole("link", { name, exact: true }).count()).toBe(
      1,
    );
  await change(page, { items: ITEMS, degraded: ["inbox:truncated"] });
  expect(
    await names
      .getByRole("link", {
        name: "Tasks 1+ items shown. Some waiting items may be missing.",
        exact: true,
      })
      .count(),
  ).toBe(1);
  await page.close();
}, 20_000);

test("an item with a choice that is not sent stays open when others arrive, and the tabs keep their place", async () => {
  const page = await pages.open("#inbox", { items: ITEMS }, DESKTOP);
  const places = async () =>
    await page.locator(".inbox-tabs a").evaluateAll((nodes) =>
      nodes.map((node) => {
        const { x, y, width, height } = node.getBoundingClientRect();
        return [x, y, width, height].map(Math.round);
      }),
    );
  const before = await places();
  const choice = page.locator('.work-detail input[value="B"]');
  await choice.check();
  const arrived = Array.from({ length: 20 }, (_, index) =>
    asked(`question:older-${index}`, 7_200_000 + index),
  );
  await change(page, { items: [...arrived, ...ITEMS] });
  expect(await choice.isChecked()).toBe(true);
  expect(await page.locator(".work-detail h2").textContent()).toBe(
    "Which format for question:format?",
  );
  expect(await places()).toEqual(before);
  // A tab that does not hold it changes the list alone.
  await tab(page, "Tasks").click();
  await at(page, "Tasks");
  expect(await choice.isChecked()).toBe(true);
  expect(await rows(page)).toEqual([away.inboxId]);
  // Neither does a tab with nothing open beside it move them.
  await change(page, { items: [] });
  await page.reload();
  await page.locator(".inbox-tabs").waitFor();
  await change(page, { items: [question] });
  expect(await page.locator(".work-detail").isHidden()).toBe(true);
  expect(await places()).toEqual(before);
  await page.close();
}, 20_000);

test("on a phone, what needs a computer comes last, and one that does not say keeps its place", async () => {
  const shown = {
    items: ITEMS,
    messages: [
      posted("Read the long report?", "computer", "a"),
      posted("Ship before the freeze?", null, "b"),
    ],
  };
  const page = await pages.open("#inbox", shown, PHONE);
  const order = async () => {
    await page.locator(".inbox-message").nth(1).waitFor({ timeout: 5_000 });
    return await page
      .locator(".inbox-list h2, .inbox-message-text")
      .allTextContents();
  };
  expect(await order()).toEqual([
    "Messages and questions · 1",
    "Ship before the freeze?",
    "Waits for you · 3",
    "Pull requests · 1",
    "Recent outcomes · 0",
    "Needs a computer · 1",
    "Read the long report?",
  ]);
  // A finger can hit each tab, and none is wider than the page.
  for (const box of await page.locator(".inbox-tabs a").all()) {
    const place = await box.boundingBox();
    expect(place?.height).toBeGreaterThanOrEqual(44);
    // Its number stands below its name, not over it, in one layout.
    const [name, count] = await box
      .locator(".tab-label, .count")
      .evaluateAll((nodes) =>
        nodes.map((node) => {
          const { top, bottom } = node.getBoundingClientRect();
          return { top, bottom };
        }),
      );
    // A hidden number has no place.
    if (count?.bottom)
      expect(count.top).toBeGreaterThanOrEqual(name?.bottom ?? 999);
    expect((place?.x ?? 0) + (place?.width ?? 999)).toBeLessThanOrEqual(390);
  }
  await tab(page, "Decisions").tap();
  await at(page, "Decisions");
  expect((await order()).at(-1)).toBe("Read the long report?");
  // An item has a page of its own here, and leads back to its tab.
  await page.locator(".inbox-row a").first().tap();
  await page.locator(".detail-back").tap();
  await page.locator(".inbox-tabs").waitFor({ timeout: 5_000 });
  await at(page, "Decisions");
  await page.close();

  const wide = await pages.open("#inbox", shown, DESKTOP);
  await wide.locator(".inbox-message").nth(1).waitFor({ timeout: 5_000 });
  expect(await wide.locator(".inbox-list h2").allTextContents()).toEqual([
    "Messages and questions · 2",
    "Waits for you · 3",
    "Pull requests · 1",
    "Recent outcomes · 0",
  ]);
  await wide.close();
}, 20_000);

test("large numbers and large text stay inside their tabs on a small phone", async () => {
  const items = Array.from({ length: 200 }, (_, index) =>
    asked(`question:${index}`, 60_000 + index),
  );
  const page = await pages.open(
    "#inbox",
    { items, degraded: ["inbox:truncated"] },
    { ...PHONE, viewport: { width: 320, height: 700 } },
  );
  for (const size of ["100%", "200%"]) {
    await page.addStyleTag({ content: `:root { font-size: ${size} }` });
    const outside = await page.locator(".inbox-tabs a").evaluateAll((nodes) =>
      nodes.flatMap((node) => {
        const tab = node.getBoundingClientRect();
        const parts = [...node.querySelectorAll(".tab-label, .count")].map(
          (part) => part.getBoundingClientRect(),
        );
        // The number goes below the name where there is no room beside it.
        const [name, count] = parts;
        const isOver =
          name && count && count.left < name.right && count.top < name.bottom;
        return parts
          .filter(
            ({ left, right }) => isOver || left < tab.left || right > tab.right,
          )
          .map(({ left, right }) => [left, right]);
      }),
    );
    expect(outside).toEqual([]);
  }
  await page.close();
}, 20_000);

const countScope =
  "Tab and menu counts leave out posted questions and messages.";
const menuInbox = (page: Page) =>
  page
    .getByRole("navigation", { name: "Jig", exact: true })
    .getByRole("link", { name: /^Inbox\b/ });

for (const items of [[question], []]) {
  test(`posted questions that need a computer are outside the counts with ${items.length} other items`, async () => {
    const page = await pages.open(
      "#inbox?tab=decisions",
      {
        items,
        messages: [posted("Read the long report?", "computer", "a")],
      },
      PHONE,
    );
    try {
      await page
        .getByRole("heading", { name: "Needs a computer · 1" })
        .waitFor();
      const scope = page.locator(".inbox-tabs + p", { hasText: countScope });
      expect(await scope.isVisible()).toBe(true);
      const cue = page
        .locator(".inbox-tab-bar .inbox-coverage")
        .getByText("A posted question is under Needs a computer.", {
          exact: true,
        });
      expect(await cue.isVisible()).toBe(true);
      expect(await menuInbox(page).getAttribute("aria-description")).toBe(
        countScope,
      );
      for (const link of [
        menuInbox(page),
        tab(page, "All"),
        tab(page, "Decisions"),
      ])
        expect(
          await link
            .locator(".count:not([hidden])")
            .evaluateAll((badges) =>
              badges.map((badge) => badge.firstChild?.textContent),
            ),
        ).toEqual(items.length ? ["1"] : []);
      await tab(page, "All").tap();
      await at(page, "All");
      expect(await cue.isVisible()).toBe(true);
    } finally {
      await page.close();
    }
  }, 20_000);
}

for (const size of [PHONE, DESKTOP]) {
  test(`Decisions says that questions may be missing from a list cut short at ${size.viewport.width}px`, async () => {
    const note = {
      ...posted("It moved.", null, "a"),
      kind: "message" as const,
    };
    const ask = posted("Read the long report?", "computer", "b");
    const page = await pages.open(
      "#inbox",
      { items: ITEMS, messages: [note], more: 2 },
      size,
    );
    page.setDefaultTimeout(4_000);
    const list = page.locator(".inbox-list");
    const cut = list.getByText(
      "This list is cut short, so posted questions may be missing here.",
      { exact: true },
    );
    const headings = async () =>
      (await list.locator("h2").allTextContents()).filter((text) =>
        /^(Messages|Needs a computer)/.test(text),
      );
    const above = () =>
      page
        .locator(".relay-nav, .inbox-tab-bar, .inbox-tabs a")
        .evaluateAll((nodes) =>
          nodes.map((node) => JSON.stringify(node.getBoundingClientRect())),
        );
    try {
      await list.getByText("2 more are not shown here.").waitFor();
      expect(await headings()).toEqual(["Messages and questions · 1+"]);
      expect(await cut.count()).toBe(0);
      const places = await above();

      // The Hub may have left out messages alone.
      await tab(page, "Decisions").click();
      await at(page, "Decisions");
      expect(await list.getByText(/\d more /).count()).toBe(0);
      expect(await headings()).toEqual(["Messages and questions"]);
      expect(await cut.isVisible()).toBe(true);
      expect(await above()).toEqual(places);

      await change(page, {
        items: ITEMS,
        messages: [ask, note],
        now: NOW + 30_000,
      });
      await list.getByText(ask.text, { exact: true }).waitFor();
      expect(await headings()).toEqual(
        size === PHONE
          ? ["Messages and questions", "Needs a computer · 1+"]
          : ["Messages and questions · 1+"],
      );
      expect(await cut.isVisible()).toBe(true);
      expect(await above()).toEqual(places);

      await tab(page, "Tasks").click();
      await at(page, "Tasks");
      expect(await headings()).toEqual([]);
      expect(await cut.count()).toBe(0);
    } finally {
      await page.close();
    }
  }, 20_000);
}

test("a computer-only question cannot slip a different row under a finger", async () => {
  const second = asked("question:second", 50_000);
  const items = [question, second];
  const page = await pages.open("#inbox?tab=decisions", { items }, PHONE);
  try {
    const row = page.locator(".inbox-row").nth(1);
    const before = await row.boundingBox();
    if (!before) throw new Error("Missing second question");
    await change(page, {
      items,
      messages: [posted("Read the long report?", "computer", "a")],
      now: NOW + 30_000,
    });
    await page.getByRole("heading", { name: "Needs a computer · 1" }).waitFor();
    const after = await row.boundingBox();
    await page.touchscreen.tap(before.x + before.width / 2, before.y + 2);
    await page.waitForURL((url) => url.hash !== "#inbox?tab=decisions");
    expect({ after, opened: new URL(page.url()).hash }).toEqual({
      after: before,
      opened: `#inbox/${encodeURIComponent(second.inboxId)}?tab=decisions`,
    });
  } finally {
    await page.close();
  }
}, 20_000);

test("unread sources with no items leave a named unknown count in the menu and All", async () => {
  const page = await pages.open(
    "#inbox",
    {
      items: [],
      degraded: ["example/app"],
    },
    DESKTOP,
  );
  try {
    for (const link of [menuInbox(page), tab(page, "All")]) {
      expect(
        await link
          .locator(".count:not([hidden]) [aria-hidden=true]")
          .textContent({ timeout: 1_000 }),
      ).toBe("?");
      expect(await link.ariaSnapshot()).toContain("Waiting item count unknown");
    }
    await change(page, { items: [] });
    for (const link of [menuInbox(page), tab(page, "All")])
      expect(await link.locator(".count:not([hidden])").count()).toBe(0);
  } finally {
    await page.close();
  }
}, 20_000);

const warningStates = [
  ["one", ["example/app"]],
  ["two", ["example/app", "inbox:truncated"]],
  ["two sources", ["example/app", "example/docs"]],
  ["wraps", [`example/${"long-repository-name-".repeat(12)}`]],
  ["clear", []],
] as const;

const extra = Array.from({ length: 10 }, (_, index) =>
  asked(`question:scroll-${index}`, 10 + index),
);
function computerPosts(count: number, phone: boolean): InboxMessage[] {
  return [
    posted("Read the report?", phone || count > 0 ? "computer" : "phone", "a"),
    posted("Check the draft?", phone || count > 1 ? "computer" : "phone", "b"),
  ].slice(0, phone ? count : 1);
}

function longerQuestion(): ViewerInboxItem {
  const { decision } = question;
  if (!decision) throw new Error("Missing test question");
  return {
    ...question,
    decision: {
      ...decision,
      framing: {
        ...decision.framing,
        steps: Array.from(
          { length: 10 },
          (_, index) =>
            `Check column ${index + 1} of the export against the original before sending it.`,
        ),
      },
    },
  };
}

for (const size of [PHONE, DESKTOP]) {
  for (const card of [false, true]) {
    for (const scrolled of [false, true]) {
      const width = size.viewport.width;
      const view = card ? "card" : "list";
      test(`coverage keeps ${view} controls still at ${width}px, ${scrolled ? "scrolled" : "at the top"}`, async () => {
        const phone = size === PHONE;
        const items = phone && card ? ITEMS : [...ITEMS, ...extra];
        const panelScrolls = size === DESKTOP && card && scrolled;
        const shown = {
          items: panelScrolls ? [longerQuestion(), ...items.slice(1)] : items,
        };
        const first = scrolled ? warningStates[0][1] : [];
        const addr = card
          ? `#inbox/${encodeURIComponent(question.inboxId)}`
          : "#inbox?tab=decisions";
        const page = await pages.open(
          addr,
          { ...shown, degraded: first, messages: computerPosts(0, phone) },
          size,
        );
        page.setDefaultTimeout(4_000);
        try {
          if (!phone)
            await page.getByText("Read the report?", { exact: true }).waitFor();
          const send = page.getByRole("button", {
            name: "Send answer",
            exact: true,
          });
          if (card) {
            await page.locator('.work-detail input[value="B"]').check();
            await page.getByRole("button", { name: "Preview answer" }).click();
          }
          await page.evaluate(
            ({ scrolled, phoneCard, panelScrolls }) => {
              const window = globalThis as unknown as Window;
              const bottom = window.document.documentElement.scrollHeight;
              window.scrollTo(0, scrolled ? (phoneCard ? bottom : 96) : 0);
              const panel = window.document.querySelector(".work-detail");
              if (panelScrolls && panel) panel.scrollTop = panel.scrollHeight;
            },
            { scrolled, phoneCard: size === PHONE && card, panelScrolls },
          );
          const baseline = await geometry(page);
          expect(baseline.scroll[0] > 0).toBe(scrolled);
          if (panelScrolls) expect(baseline.scroll[1]).toBeGreaterThan(0);
          const snapshots = [];
          const steps = [
            ...warningStates.map(([step, degraded]) => ({
              step,
              degraded,
              cue: 0,
            })),
            ...(
              [
                ["clear", 1],
                ["clear", 2],
                ["one", 2],
                ["one", 1],
                ["one", 0],
                ["clear", 0],
                ["one", 0],
                ["one", 1],
                ["one", 2],
                ["clear", 2],
                ["clear", 1],
                ["one", 1],
                ["clear", 1],
                ["clear", 2],
                ["two", 2],
                ["wraps", 2],
                ["clear", 2],
                ["clear", 1],
                ["clear", 0],
              ] as const
            ).map(([step, cue]) => ({
              step,
              degraded:
                warningStates.find(([name]) => name === step)?.[1] ?? [],
              cue,
            })),
          ];
          for (const [index, { step, degraded, cue }] of steps.entries()) {
            const messages = computerPosts(cue, phone);
            await change(page, {
              ...shown,
              degraded,
              messages,
              now: NOW + 30_000 * (index + 1),
            });
            await page.waitForFunction(
              ({ cue, total }) => {
                const { document } = globalThis as unknown as Window;
                const messages = [
                  ...document.querySelectorAll(".inbox-message"),
                ];
                return (
                  messages.length === total &&
                  messages.filter((message) =>
                    [...message.querySelectorAll("dd")].some(
                      (fact) => fact.textContent === "needs a computer",
                    ),
                  ).length === cue
                );
              },
              { cue: phone ? cue : Math.min(cue, 1), total: messages.length },
            );
            const cueText =
              cue === 1
                ? "A posted question is under Needs a computer."
                : `${cue} posted questions are under Needs a computer.`;
            const cueNode = page
              .locator(".inbox-tab-bar .inbox-coverage")
              .getByText(/posted questions? (?:is|are) under Needs a computer/);
            expect(await cueNode.allTextContents()).toEqual(
              phone && cue ? [cueText] : [],
            );
            if (phone && !card && cue && (step === "one" || step === "wraps")) {
              const overflows = await page
                .locator(".inbox-tab-bar .inbox-coverage")
                .evaluate((node) => node.scrollHeight > node.clientHeight);
              expect(overflows).toBe(step === "wraps");
            }
            const warning = page
              .getByText(/^Source coverage is partial/)
              .filter({ visible: true });
            const truncation = page
              .getByText(/^Showing the first 200 waiting items/)
              .filter({ visible: true });
            const visible = [await warning.count(), await truncation.count()];
            const wrapping =
              step === "wraps"
                ? await warning.evaluate((node) => {
                    const { document } = globalThis as unknown as Window;
                    const text = document.createRange();
                    text.selectNodeContents(node);
                    return {
                      lines: text.getClientRects().length,
                      words: node.textContent,
                    };
                  })
                : undefined;
            const frame = await geometry(page);
            const sendBox = card ? await send.boundingBox() : null;
            const sendHit = card
              ? await send.evaluate((node) => {
                  const { x, y, width, height } = node.getBoundingClientRect();
                  const { document } = globalThis as unknown as Window;
                  return (
                    node ===
                    document
                      .elementFromPoint(x + width / 2, y + height / 2)
                      ?.closest("button")
                  );
                })
              : null;
            snapshots.push({
              step,
              cue,
              frame,
              sendBox,
              sendHit,
              visible,
              wrapping,
            });
          }
          if (process.env.JIG_INBOX_GEOMETRY)
            console.info(
              JSON.stringify({
                width,
                view,
                scrolled,
                baseline: baseline.scroll,
                measured: snapshots.map(
                  ({
                    step,
                    cue,
                    frame,
                    sendBox,
                    sendHit,
                    visible,
                    wrapping,
                  }) => ({
                    step,
                    cue,
                    scroll: frame.scroll,
                    menu: frame.controls.find(({ part }) => part === "menu"),
                    tabs: frame.controls.find(({ part }) => part === "tabs"),
                    firstRow: frame.controls.find(({ part }) => part === "row"),
                    sendBox,
                    sendHit,
                    visible,
                    wraps: wrapping?.lines,
                  }),
                ),
              }),
            );
          for (const {
            frame,
            sendHit,
            step,
            cue,
            visible,
            wrapping,
          } of snapshots) {
            expect(frame, `warning=${step} cue=${cue}`).toEqual(baseline);
            expect(visible).toEqual([
              step === "clear" ? 0 : 1,
              step === "two" ? 1 : 0,
            ]);
            if (card) expect(sendHit).toBe(true);
            if (wrapping) {
              expect(wrapping.lines).toBeGreaterThan(1);
              expect(wrapping.words).toContain(warningStates[3][1][0]);
            }
          }
        } finally {
          await page.close();
        }
      }, 20_000);
    }
  }
}

const otherTasks = Array.from({ length: 200 }, (_, index) =>
  item("budget-exhausted", `away:task-${index}`, `Machine away: Task ${index}`),
);
const known = { count: 9, badge: "9", degraded: [] };
const countStates = [
  known,
  { count: 10, badge: "10", degraded: [] },
  { count: 0, badge: "?", degraded: [REPO] },
  { count: 200, badge: "200+", degraded: ["inbox:truncated"] },
  { count: 0, badge: "", degraded: [] },
];
const ordinaryPosts = ["a", "b", "c", "d", "e"].map((id) =>
  posted(`Check export ${id}?`, "phone", id),
);
const latePost = posted("Check the full report?", "computer", "f");

for (const size of [PHONE, DESKTOP]) {
  for (const card of [false, true]) {
    for (const scrolled of [false, true]) {
      test(`count changes keep the ${card ? "receipt" : "list"} steady at ${size.viewport.width}px ${scrolled ? "scrolled" : "at the top"}`, async () => {
        // The extra waiting items are all Tasks. The Decisions list continues
        // to show the same posted questions and, if open, the same receipt.
        const items = otherTasks.slice(0, known.count);
        const here = card ? [question, ...items] : items;
        const hash = card
          ? `#inbox/${encodeURIComponent(question.inboxId)}`
          : "#inbox";
        const messages =
          size === PHONE ? [...ordinaryPosts, latePost] : ordinaryPosts;
        const page = await pages.open(
          `${hash}?tab=decisions`,
          { items: here, messages },
          size,
        );
        try {
          if (card) {
            const reply = await holdAnswer(page);
            await page.locator('.work-detail input[value="B"]').check();
            await page
              .locator('.work-detail input[type="text"]')
              .fill("WWWW WWWW WWWW. ".repeat(62));
            await page.getByRole("button", { name: "Preview answer" }).click();
            await page.getByRole("button", { name: "Send answer" }).click();
            await reply("recorded");
            await page.getByText("Decision receipt", { exact: true }).waitFor();
          }
          await page
            .getByText("Check export e?", { exact: true })
            .waitFor({ state: "attached" });
          await page.evaluate((scrolled) => {
            (globalThis as unknown as Window).scrollTo(0, scrolled ? 96 : 0);
          }, scrolled);
          const baseline = await geometry(page);
          expect(baseline.scroll[0] > 0).toBe(scrolled);
          const steps = [...countStates, ...countStates.toReversed()];
          for (const [index, { count, badge, degraded }] of steps.entries()) {
            const nextMessages =
              index < countStates.length ? messages : ordinaryPosts;
            await change(page, {
              items: otherTasks.slice(0, count),
              degraded,
              messages: nextMessages,
              now: NOW + 30_000 * (index + 1),
            });
            await page.waitForFunction(
              (count) =>
                (globalThis as unknown as Window).document.querySelectorAll(
                  ".inbox-message",
                ).length === count,
              nextMessages.length,
            );
            const counts = await page
              .locator(".relay-nav .count.inbox, .inbox-tabs a")
              .evaluateAll((nodes) =>
                nodes.map((node) => {
                  const count = node.matches(".count")
                    ? node
                    : node.querySelector(".count");
                  return count?.hasAttribute("hidden")
                    ? ""
                    : count?.firstChild?.textContent;
                }),
              );
            const none = badge === "200+" ? "0+" : badge === "?" ? "?" : "";
            expect(counts).toEqual([badge, badge, none, badge, none]);
            expect(await geometry(page), `count=${badge || "zero"}`).toEqual(
              baseline,
            );
          }
        } finally {
          await page.close();
        }
      }, 20_000);
    }
  }
}

for (const end of [
  "refused",
  "lost",
  "recorded",
  "settled elsewhere",
  "version changed",
] as const) {
  test(`a choice open on Tasks has its draft label only while editable (${end})`, async () => {
    const page = await pages.open(
      "#inbox?tab=decisions",
      { items: ITEMS },
      DESKTOP,
    );
    page.setDefaultTimeout(4_000);
    try {
      const card = page.locator(".work-detail");
      const draft = card.getByText("Draft from Decisions", { exact: true });
      const choice = card.locator('input[value="B"]');
      await choice.check();
      expect(await draft.isVisible()).toBe(false);
      await tab(page, "Tasks").click();
      await at(page, "Tasks");
      expect(await choice.isChecked()).toBe(true);
      expect(await draft.isVisible()).toBe(true);
      if (end === "settled elsewhere") {
        await change(page, {
          items: ITEMS.filter((item) => item !== question),
        });
        expect(await card.getByText("Ended", { exact: true }).isVisible()).toBe(
          true,
        );
        expect(await choice.count()).toBe(0);
      } else if (end === "version changed") {
        const digest = `sha256:${"f".repeat(64)}`;
        const { decision } = question;
        if (!decision) throw new Error("Missing test question");
        const revised = {
          ...question,
          questionDigest: digest,
          decision: { ...decision, questionDigest: digest },
        };
        await change(page, { items: [revised, ...ITEMS.slice(1)] });
        expect(await choice.isChecked()).toBe(false);
      } else {
        const reply = await holdAnswer(page);
        await card.getByRole("button", { name: "Preview answer" }).click();
        await card.getByRole("button", { name: "Send answer" }).click();
        expect(
          await card.getByText("Sending…", { exact: true }).isVisible(),
        ).toBe(true);
        expect(await draft.isVisible()).toBe(false);
        await reply(end);
        const message = {
          refused: "Nothing was recorded.",
          lost: "Outcome unknown",
          recorded: "Answered",
        }[end];
        await card.getByText(message).first().waitFor({ state: "visible" });
        if (end === "refused") {
          expect(await choice.isChecked()).toBe(true);
          expect(await choice.isEnabled()).toBe(true);
          expect(await draft.isVisible()).toBe(true);
          await card.locator('input[value="A"]').check();
          expect(await draft.isVisible()).toBe(true);
          await tab(page, "Decisions").click();
          await at(page, "Decisions");
          expect(await card.locator('input[value="A"]').isChecked()).toBe(true);
        }
        if (end === "lost")
          expect(
            await card
              .getByRole("button", { name: "Send the same answer again" })
              .isEnabled(),
          ).toBe(true);
      }
      expect(await draft.isVisible()).toBe(false);
    } finally {
      await page.close();
    }
  }, 20_000);
}

test("a link to a decision under Tasks names All in the resulting address", async () => {
  const href = `#inbox/${encodeURIComponent(question.inboxId)}`;
  const page = await pages.open(`${href}?tab=tasks`, { items: ITEMS }, DESKTOP);
  try {
    await at(page, "All", question.inboxId);
    expect(
      await page
        .getByRole("heading", { name: `Which format for ${question.inboxId}?` })
        .isVisible(),
    ).toBe(true);
  } finally {
    await page.close();
  }
}, 20_000);
