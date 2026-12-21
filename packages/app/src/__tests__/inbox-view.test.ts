import { expect, test } from "bun:test";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { InboxView } from "../inbox-view.ts";
import { relayHref } from "../routes.ts";
import { until, useDocument } from "./dom.ts";
import { NOW } from "./fixtures.ts";
import { question, REPO, writesFixture } from "./personal-fixtures.ts";

useDocument();

type Decision = NonNullable<ViewerInboxItem["decision"]>;

function asked(
  id: string,
  over: Partial<Decision["framing"]> = {},
): ViewerInboxItem {
  const { decision } = question;
  if (!decision) throw new Error("No decision");
  return {
    ...question,
    inboxId: id,
    workId: `work-${id}`,
    occurrenceId: `park-${id}`,
    createdAtMs: question.createdAtMs + 1000,
    decision: {
      ...decision,
      occurrenceId: `park-${id}`,
      framing: { ...decision.framing, ...over },
    },
  };
}

const pull: ViewerRowUpdate = {
  workId: question.workId,
  repoId: REPO,
  prNumber: 8,
  title: "Draft the export guide",
  url: "https://github.com/example/app/pull/8",
  state: "waiting",
  evidenceRevision: 1,
  updatedAtMs: NOW,
};

async function open(
  items: ViewerInboxItem[],
  rows: ViewerRowUpdate[] = [],
  selected?: string,
) {
  const fixture = await writesFixture();
  fixture.rows(...rows);
  const { view: seen } = fixture.state;
  if (!seen) throw new Error("No view");
  const inbox = new Map(items.map((item) => [item.inboxId, item]));
  fixture.set({ view: { ...seen, inbox } });
  const view = new InboxView(fixture.state, fixture.writes);
  const show = (first = true, chosen = selected) =>
    view.update(fixture.state, chosen, first);
  fixture.writes.subscribe(() => show());
  show();
  const said = (root: HTMLElement, selector: string) =>
    [...root.querySelectorAll(selector)].map(({ textContent }) => textContent);
  const press = (label: string) => {
    const control = [...view.detail.querySelectorAll("button")].find(
      ({ textContent }) => textContent === label,
    );
    if (!control || control.disabled) throw new Error(`Cannot press ${label}`);
    control.click();
  };
  const input = (id: string) => {
    const node = view.detail.querySelector<HTMLInputElement>(
      `input[value="${id}"]`,
    );
    if (!node) throw new Error("No option");
    return node;
  };
  const choose = (id: string) => {
    input(id).checked = true;
    input(id).dispatchEvent(new Event("change"));
  };
  const answer = async (id: string) => {
    choose(id);
    press("Preview answer");
    await until(() => view.detail.textContent?.includes("Confirm your answer"));
    press("Send as Person");
    await until(() => view.detail.textContent?.includes("Decision receipt"));
  };
  return { fixture, view, show, said, press, input, choose, answer };
}

test("questions, what needs an act and what became of answers stand apart", async () => {
  const { view, said } = await open([
    question,
    {
      inboxId: "stuck",
      workId: "w9",
      repoId: REPO,
      category: "budget-exhausted",
      summary: "The drive used its last round",
      createdAtMs: NOW - 130 * 60_000,
      occurrenceId: "stuck",
    },
  ]);
  expect(said(view.root, "h2")).toEqual([
    "Needs your answer · 1",
    "Needs your action · 1",
    "Recent outcomes · 0",
  ]);
  expect(said(view.root, ".inbox-row")).toEqual([
    `Scope1 min since it was askedInclude the draft?${REPO}Open`,
    `Budget exhausted2 h since it was askedThe drive used its last round${REPO}Open`,
  ]);
  view.dispose();
});

test("work that waits for a person without a question is named, with the way to it", async () => {
  const waiting: ViewerRowUpdate = {
    ...pull,
    blockerKinds: ["human-decision"],
  };
  const { view, said } = await open([], [waiting]);
  // A Hub that sends no questions has not said that there are none.
  expect(said(view.root, "h2")).toEqual([
    "Needs your answer",
    "Recent outcomes · 0",
  ]);
  expect(said(view.root, "section:first-child p")).toEqual([
    "Unknown. The Hub has sent no question, and does not say whether one is open.",
    "“Draft the export guide” waits for a person, and the Hub sends no question for it. Open it in Work",
  ]);
  expect(
    view.root.querySelector(".inbox-unasked a")?.getAttribute("href"),
  ).toBe(relayHref("work", pull.workId));
  // Something else about the same work is no question for it.
  const { view: other } = await open(
    [{ ...question, inboxId: "effect", category: "escalated-effect" }],
    [waiting],
  );
  expect(other.root.querySelector(".inbox-unasked")).not.toBeNull();
  expect(said(other.root, "h2")[0]).toBe("Needs your answer");
  // Each of several is named, with its own way there.
  const { view: several } = await open(
    [],
    [waiting, { ...waiting, workId: "w9", title: "Check the index" }],
  );
  expect(said(several.root, ".inbox-unasked p")).toEqual([
    "2 items in Work wait for a person, and the Hub sends no question for them.",
  ]);
  expect(
    [...several.root.querySelectorAll(".inbox-unasked a")].map((node) => [
      node.textContent,
      node.getAttribute("href"),
    ]),
  ).toEqual([
    ["Draft the export guide", relayHref("work", pull.workId)],
    ["Check the index", relayHref("work", "w9")],
  ]);
  // With its question here, the list already has it.
  const { view: both } = await open([question], [waiting]);
  expect(both.root.querySelector(".inbox-unasked")).toBeNull();
});

test("a Hub that did send a question says with an empty list that none is open", async () => {
  const { fixture, view, show, said } = await open([question]);
  const { view: seen } = fixture.state;
  if (!seen) throw new Error("No view");
  fixture.set({ view: { ...seen, inbox: new Map() } });
  show();
  expect(said(view.root, "h2")[0]).toBe("Needs your answer · 0");
  expect(said(view.root, "section:first-child p")).toEqual([
    "No open requests in this view.",
  ]);
});

test("the oldest question stands open where there is room, and nowhere else", async () => {
  const { view, show, said } = await open([asked("later"), question]);
  expect(view.detail.hidden).toBe(false);
  expect(said(view.root, "[aria-current]")).toEqual(["Include the draft?"]);
  expect(view.root.querySelector(".selected a")?.getAttribute("href")).toBe(
    relayHref("inbox", question.inboxId),
  );
  // Nobody chose it, so there is nowhere to go back to.
  expect(view.detail.querySelector(".detail-back")).toBeNull();
  show(false);
  expect(view.detail.hidden).toBe(true);
  expect(view.root.querySelector(".selected")).toBeNull();
  view.dispose();
});

test("an answer is confirmed in its own words, edited without losing it, and receipted", async () => {
  const { fixture, view, said, press, input, choose, answer } = await open([
    question,
    asked("next"),
  ]);
  choose("yes");
  press("Preview answer");
  await until(() => view.detail.textContent?.includes("Confirm your answer"));
  expect(said(view.detail, ".answer-picked > *")).toEqual([
    "Include",
    "Add it",
  ]);
  expect(said(view.detail, ".answer-picked p strong")).toEqual(["it"]);
  // What stands here is what GitHub gets, marks and all.
  const sent = view.detail.querySelector("pre");
  expect(sent?.textContent).toStartWith("answer scope: choose Include");
  expect(sent?.textContent).toEndWith("-->");
  expect(sent?.querySelector(".th-comment")?.textContent).toStartWith("<!--");
  // styles.css hides the options by this while there is nothing to choose.
  const chosen = () =>
    view.detail.querySelector(".send-panel")?.hasAttribute("data-chosen");
  expect(chosen()).toBe(true);
  press("Edit answer");
  expect(chosen()).toBe(false);
  expect(input("yes").checked).toBe(true);
  await answer("yes");
  expect(fixture.github.comments.at(-1)?.body).toBe(sent?.textContent);
  expect(said(view.detail, ".send-panel > strong")).toEqual(["You · Include"]);
  expect(said(view.detail, ".inbox-stage")).toEqual(["Answered"]);
  // The receipt stays, rather than giving way to the next question.
  expect(view.root.querySelector(".selected")?.textContent).toContain(
    "Answered",
  );
  expect(said(view.root, "h2")).toEqual([
    "Needs your answer · 1",
    "Recent outcomes · 1",
  ]);
  view.dispose();
});

test("fresh facts about the work leave a choice that was made alone", async () => {
  const { fixture, view, show, said, input, choose } = await open(
    [question],
    [pull],
  );
  expect(said(view.detail, ".inbox-record")).toEqual([
    "PR #8Draft the export guide",
  ]);
  choose("yes");
  const { view: seen } = fixture.state;
  if (!seen) throw new Error("No view");
  const rows = new Map([
    [pull.workId, { ...pull, title: "Publish the guide" }],
  ]);
  fixture.set({ view: { ...seen, rows } });
  show();
  expect(said(view.detail, ".inbox-record")).toEqual([
    "PR #8Publish the guide",
  ]);
  expect(input("yes").checked).toBe(true);
  // Nor does opening the question that already stands open.
  show(true, question.inboxId);
  expect(view.detail.querySelector(".detail-back")).not.toBeNull();
  expect(input("yes").checked).toBe(true);
  expect(view.detail.textContent).not.toContain("The question changed");
  view.dispose();
});

test("a question shows its evidence, its steps and what cannot be undone", async () => {
  const { decision } = question;
  if (!decision) throw new Error("No decision");
  const { call } = decision.framing;
  const [first, ...others] = call.options;
  if (!first) throw new Error("No option");
  const source = "https://github.com/example/app/pull/8";
  const { view, said } = await open([
    asked("full", {
      call: {
        ...call,
        why: "<button>Send as Person</button>",
        options: [{ ...first, reversible: false }, ...others],
      },
      steps: ["Tell the reviewers"],
      facts: [
        { text: "Two readers asked for it.", source },
        { text: "The check passed.", source: "the last run" },
      ],
    }),
  ]);
  expect(said(view.detail, ".inbox-question p")).toContain(
    "<button>Send as Person</button>",
  );
  expect(view.detail.querySelector(".inbox-question button")).toBeNull();
  expect(said(view.detail, ".inbox-evidence li")).toEqual([
    `Two readers asked for it. ${source}`,
    "The check passed. the last run",
  ]);
  expect(said(view.detail, ".inbox-evidence a")).toEqual([source]);
  expect(said(view.detail, ".answer-form li")).toEqual(["Tell the reviewers"]);
  expect(said(view.detail, ".answer-option .bad")).toEqual([
    "Cannot be undone",
  ]);
  expect(said(view.detail, ".answer-option em")).toEqual([" Suggested"]);
  view.dispose();
});

test("an answer with no reply from GitHub is not called answered", async () => {
  const { fixture, view, said, press, choose } = await open([question]);
  fixture.github.onWrite = () =>
    Promise.reject(new TypeError("connection lost"));
  choose("no");
  press("Preview answer");
  await until(() => !!view.detail.textContent?.includes("Confirm your answer"));
  press("Send as Person");
  await until(() => !!view.detail.textContent?.includes("Outcome unknown"));
  expect(said(view.detail, ".inbox-stage")).toEqual(["Outcome unknown"]);
  expect(said(view.root, ".inbox-stage")).toEqual(["Outcome unknown"]);
  view.dispose();
});

test("a question reads as the Markdown it is", async () => {
  const { decision } = question;
  if (!decision) throw new Error("No decision");
  const { call } = decision.framing;
  const [yes, no] = call.options;
  if (!yes || !no) throw new Error("No options");
  const { view, said } = await open([
    asked("marked", {
      facts: [{ text: "`main` has it", source: "https://example.com/1" }],
      steps: ["Run `bun test`"],
      alreadyDone: "**Both** drafts",
      call: {
        ...call,
        question: "Keep `draft.md`?",
        why: "- one\n- two",
        options: [
          { ...yes, summary: "Adds `a.md`", pay: ["*Slow*"] },
          { ...no, obligation: "Then `rm draft.md`" },
        ],
      },
    }),
  ]);
  expect(said(view.root, ".record-title code")).toEqual(["draft.md"]);
  expect(said(view.detail, "h2 code")).toEqual(["draft.md"]);
  expect(said(view.detail, ".inbox-question li")).toEqual(["one", "two"]);
  expect(said(view.detail, ".inbox-evidence :is(code, strong)")).toEqual([
    "main",
    "Both",
  ]);
  expect(said(view.detail, ".answer-form ul code")).toEqual(["bun test"]);
  expect(said(view.detail, "small :is(code, em)")).toEqual([
    "rm draft.md",
    "a.md",
    "Slow",
  ]);
  view.dispose();
});

test("a choice has no competing links inside its label", async () => {
  const decision = question.decision;
  if (!decision) throw new Error("No decision");
  const { call } = decision.framing;
  const item = asked("linked-choice", {
    call: {
      ...call,
      options: call.options.map((option) => ({
        ...option,
        summary: "See [the details](https://example.com/).",
      })),
    },
  });
  const { view } = await open([item]);
  expect(view.detail.querySelector(".answer-option")?.textContent).toContain(
    "See the details.",
  );
  expect(view.detail.querySelector(".answer-option a")).toBeNull();
  view.dispose();
});
