import { expect, test } from "bun:test";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { InboxView } from "../inbox-view.ts";
import type { LiveState } from "../live-viewer.ts";
import { relayHref } from "../routes.ts";
import { WorkActions } from "../work-actions.ts";
import { WorkDetail } from "../work-detail.ts";
import { until, useDocument } from "./dom.ts";
import { NOW } from "./fixtures.ts";
import { question, REPO, writesFixture } from "./personal-fixtures.ts";

type Capabilities = NonNullable<LiveState["authority"]>["capabilities"];

/** A person who may operate and merge. */
const MERGES: Capabilities = ["work.read", "work.operate", "work.merge"];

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
  capabilities?: Capabilities,
) {
  const fixture = await writesFixture();
  fixture.rows(...rows);
  const { view: seen, authority } = fixture.state;
  if (!seen) throw new Error("No view");
  const inbox = new Map(items.map((item) => [item.inboxId, item]));
  fixture.set({
    view: { ...seen, inbox },
    ...(capabilities && authority
      ? {
          authority: {
            ...authority,
            capabilities: [...capabilities],
            repositories: [REPO],
            workIdentities: [{ source: "github.com", id: "octo" }],
          },
        }
      : {}),
  });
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

test("a question stands before what else waits, and what became of answers apart", async () => {
  const { view, said } = await open([
    question,
    {
      inboxId: "exhausted:w9:1",
      workId: "w9",
      repoId: REPO,
      category: "budget-exhausted",
      summary: "The drive used its last round",
      createdAtMs: NOW - 130 * 60_000,
      occurrenceId: "stuck",
    },
  ]);
  expect(said(view.root, "h2")).toEqual([
    "Waits for you · 2",
    "Recent outcomes · 0",
  ]);
  expect(said(view.root, ".inbox-row")).toEqual([
    `Scope1m since it was askedInclude the draft?${REPO}Open`,
    `Attempts spent2h waitingThe drive used its last round${REPO}Handed off`,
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
    "Waits for you",
    "Recent outcomes · 0",
  ]);
  expect(said(view.root, ".inbox-tab-bar + section p")).toEqual([
    "Not covered yet. Jig has sent no agent’s question to this page. Whoever runs the hub has to turn on agent questions first.",
    "“Draft the export guide” waits for a person, and Jig sends no question for it. Open it in Work",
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
  expect(other.root.textContent).toContain("Not covered yet.");
  // An approval item for the same work covers its human-decision blocker.
  const { view: covered } = await open(
    [
      {
        inboxId: "publication:0123456789abcdef01234567",
        workId: waiting.workId,
        repoId: REPO,
        category: "review-ready",
        summary: "Draft pull request waits for approval: PR #8",
        createdAtMs: NOW - 60_000,
      },
    ],
    [waiting],
  );
  expect(covered.root.querySelector(".inbox-unasked")).toBeNull();
  // Each of several is named, with its own way there.
  const { view: several } = await open(
    [],
    [waiting, { ...waiting, workId: "w9", title: "Check the index" }],
  );
  expect(said(several.root, ".inbox-unasked p")).toEqual([
    "2 items in Work wait for a person, and Jig sends no question for them.",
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
  expect(said(view.root, "h2")[0]).toBe("Waits for you · 0");
  expect(said(view.root, ".inbox-tab-bar + section p")).toEqual([
    "No decision or task is shown in this group.",
  ]);
});

test("an answer in the person's own words is bound to the question and receipted", async () => {
  const { fixture, view, said, press, choose } = await open([question]);
  const text =
    view.detail.querySelector<HTMLInputElement>('input[type="text"]');
  if (!text) throw new Error("No text field");
  choose("in-words");
  expect(said(view.detail, "fieldset label.facet-field")).toEqual([
    "Your answer (public)",
  ]);
  expect(() => press("Preview answer")).toThrow("Cannot press");
  text.value = "Only the first half";
  text.dispatchEvent(new Event("input"));
  press("Preview answer");
  await until(() => view.detail.textContent?.includes("Confirm your answer"));
  const sent = view.detail.querySelector("pre")?.textContent;
  expect(sent).toStartWith("answer scope: Only the first half [16b74bb8ddf6]");
  press("Send as Person");
  await until(() => view.detail.textContent?.includes("Decision receipt"));
  expect(fixture.github.comments.at(-1)?.body).toBe(sent);
  expect(said(view.detail, ".send-panel > strong")).toEqual([
    "You · in your own words",
  ]);
});

test("the oldest question stands open where there is room, and nowhere else", async () => {
  const { view, show, said } = await open([asked("later"), question]);
  expect(view.detail.hidden).toBe(false);
  expect(said(view.root, ".inbox-row [aria-current]")).toEqual([
    "Include the draft?",
  ]);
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
    "Waits for you · 1",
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

test("a question displays its title and reason as plain text", async () => {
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
        question: "Keep `draft.md`\u202e?",
        why: "- one\n- two",
        options: [
          { ...yes, summary: "Adds `a.md`", pay: ["*Slow*"] },
          { ...no, obligation: "Then `rm draft.md`" },
        ],
      },
    }),
  ]);
  expect(said(view.root, ".record-title")).toContain(
    "Keep `draft.md`‹U+202E›?",
  );
  expect(said(view.detail, "h2")).toEqual(["Keep `draft.md`‹U+202E›?"]);
  expect(said(view.detail, ".inbox-question li")).toEqual([]);
  expect(view.detail.querySelector(".inbox-question")?.textContent).toContain(
    "- one\n- two",
  );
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

test("action items appear in priority order with plain-language labels and direct links", async () => {
  const items: ViewerInboxItem[] = [
    {
      inboxId: "exhausted:issue:github.com:1:9:1",
      workId: "issue:github.com:1:9",
      repoId: REPO,
      category: "budget-exhausted",
      summary: "No attempts remain: #9 · Retry loop",
      createdAtMs: NOW - 120 * 60_000,
    },
    {
      inboxId: "merge-ready:pull:github.com:1:5:abc",
      workId: "pull:github.com:1:5",
      repoId: REPO,
      category: "merge-ready",
      summary: "Ready to merge: PR #5 · Add theme",
      createdAtMs: NOW - 90 * 60_000,
    },
    {
      inboxId: "round:pull:github.com:1:4:2:no-progress",
      workId: "pull:github.com:1:4",
      repoId: REPO,
      category: "budget-exhausted",
      summary: "Two repair rounds made no progress: PR #4 · Fix cache",
      createdAtMs: NOW - 60 * 60_000,
    },
    {
      inboxId: "publication:0123456789abcdef01234567",
      workId: "issue:github.com:1:3",
      repoId: REPO,
      category: "review-ready",
      summary: "Draft pull request waits for approval: #3 · Export guide",
      createdAtMs: NOW - 30 * 60_000,
    },
    {
      inboxId: "effect:res-1",
      workId: "issue:github.com:1:2",
      repoId: REPO,
      category: "escalated-effect",
      summary: "Branch push outcome unknown for #2 · Auth fix",
      createdAtMs: NOW - 5 * 60_000,
    },
  ];
  const { view, show, said } = await open(items, [], undefined, MERGES);
  // In strict priority order, with pull requests in a group of their own.
  expect(said(view.root, "h2")).toEqual([
    "Waits for you · 4",
    "Pull requests · 1",
    "Recent outcomes · 0",
  ]);
  expect(said(view.root, ".inbox-row .record-title")).toEqual([
    "Did the branch push for “Auth fix” arrive?",
    "Publish “Export guide”?",
    "Repairs stopped on “Fix cache”",
    "Try “Retry loop” again?",
    "Merge “Add theme”?",
  ]);
  // Plain-language category labels (no raw enum strings).
  const firstRowText = view.root.querySelector(".inbox-row")?.textContent ?? "";
  expect(firstRowText).toContain("Unknown write");
  expect(firstRowText).not.toContain("Escalated effect");
  // Uncovered category is explicitly named as not covered, never "· 0".
  expect(view.root.textContent).toContain("Not covered yet");

  // Merge-ready item links directly to Merge.
  show(true, "merge-ready:pull:github.com:1:5:abc");
  expect(view.detail.querySelector(".open-work")?.getAttribute("href")).toBe(
    relayHref("merge", "pull:github.com:1:5"),
  );
  view.dispose();
});

test("degraded sources are shown as partial coverage rather than zero items", async () => {
  const fixture = await writesFixture();
  const { view: seen } = fixture.state;
  if (!seen) throw new Error("No view");
  fixture.set({
    view: {
      ...seen,
      inbox: new Map(),
      health: { ...seen.health, degradedSources: ["sample/widgets"] },
    },
  });
  const view = new InboxView(fixture.state, fixture.writes);
  view.update(fixture.state, undefined, true);
  expect(view.root.textContent).toContain("sample/widgets");
  expect(
    [...view.root.querySelectorAll("h2")].map((h) => h.textContent),
  ).toContain("Waits for you");
  view.dispose();
});

test("escalated merge, agent launch, and write each give their accurate next step", async () => {
  const items: ViewerInboxItem[] = [
    {
      inboxId: "merge-escalation:req-1",
      workId: "pull:github.com:1:12",
      repoId: REPO,
      category: "escalated-effect",
      summary: "Merge outcome unknown for PR #12 · Ship export",
      createdAtMs: NOW - 10 * 60_000,
    },
    {
      inboxId: "effect:launch-1",
      workId: "issue:github.com:1:13",
      repoId: REPO,
      category: "escalated-effect",
      summary: "Agent launch outcome unknown for #13 · Fix queue",
      createdAtMs: NOW - 8 * 60_000,
    },
    {
      inboxId: "effect:push-1",
      workId: "issue:github.com:1:14",
      repoId: REPO,
      category: "escalated-effect",
      summary: "Branch push outcome unknown for #14 · Auth fix",
      createdAtMs: NOW - 5 * 60_000,
    },
  ];
  const { view, show } = await open(items);

  // Merge escalation points to Merge and does not tell the owner to run resolve-effect.
  show(true, "merge-escalation:req-1");
  expect(view.detail.querySelector(".open-work")?.getAttribute("href")).toBe(
    relayHref("merge", "pull:github.com:1:12"),
  );
  expect(view.detail.querySelector(".open-work")?.textContent).toContain(
    "Open in Merge",
  );
  const mergeGuidance =
    view.detail.querySelector(".inbox-guidance")?.textContent ?? "";
  expect(mergeGuidance).toContain("Merge");
  expect(mergeGuidance).not.toContain("resolve-effect");

  // Agent launch names its host-reconnect / revoke path rather than a plain write check.
  show(true, "effect:launch-1");
  expect(view.detail.querySelector(".eyebrow")?.textContent).toBe(
    "#13 / Unknown launch",
  );
  expect(view.detail.querySelector(".inbox-guidance")?.textContent).toContain(
    "reconnect",
  );

  // Ordinary write is settled on its own card.
  show(true, "effect:push-1");
  expect(view.detail.querySelector(".inbox-guidance")?.textContent).toContain(
    "looks at the destination again",
  );
  view.dispose();
});

test("truncated Inbox warns clearly and does not display a misleading complete count", async () => {
  const fixture = await writesFixture();
  const { view: seen } = fixture.state;
  if (!seen) throw new Error("No view");
  const item: ViewerInboxItem = {
    inboxId: "effect:res-1",
    workId: "issue:github.com:1:2",
    repoId: REPO,
    category: "escalated-effect",
    summary: "Branch push outcome unknown for #2 · Auth fix",
    createdAtMs: NOW - 5 * 60_000,
  };
  fixture.set({
    view: {
      ...seen,
      inbox: new Map([[item.inboxId, item]]),
      health: { ...seen.health, degradedSources: ["inbox:truncated"] },
    },
  });
  const view = new InboxView(fixture.state, fixture.writes);
  view.update(fixture.state, undefined, true);
  expect(view.root.textContent).toContain("first 200");
  expect(
    [...view.root.querySelectorAll("h2")].map((h) => h.textContent),
  ).toContain("Waits for you · 1+");
  view.dispose();
});

test("switching scope resets question-coverage latch so empty inbox does not claim zero", async () => {
  const { fixture, view, show, said } = await open([question]);
  const { view: seen } = fixture.state;
  if (!seen) throw new Error("No view");
  fixture.set({
    scopeEpoch: fixture.state.scopeEpoch + 1,
    view: { ...seen, inbox: new Map() },
  });
  show();
  expect(said(view.root, "h2")[0]).toBe("Waits for you");
  expect(said(view.root, ".inbox-tab-bar + section p")).toEqual([
    "Not covered yet. Jig has sent no agent’s question to this page. Whoever runs the hub has to turn on agent questions first.",
  ]);
  view.dispose();
});

test("kept unconfirmed Inbox cards show Unconfirmed stage and offer no action link or form", async () => {
  const pub: ViewerInboxItem = {
    inboxId: "publication:0123456789abcdef01234567",
    workId: pull.workId,
    repoId: REPO,
    category: "review-ready",
    summary: "Draft pull request waits for approval: PR #8",
    createdAtMs: NOW - 60_000,
  };
  const fixture = await writesFixture();
  fixture.rows(pull);
  const { view: seen } = fixture.state;
  if (!seen) throw new Error("No view");
  fixture.set({
    kept: true,
    current: false,
    phase: "connecting",
    view: { ...seen, inbox: new Map([[pub.inboxId, pub]]) },
  });
  const view = new InboxView(fixture.state, fixture.writes);
  view.update(fixture.state, pub.inboxId, true);

  // Kept card must say Unconfirmed (never Waiting) and omit the navigable action link.
  expect(view.root.querySelector(".inbox-stage")?.textContent).toBe(
    "Unconfirmed",
  );
  expect(view.detail.querySelector(".inbox-stage")?.textContent).toBe(
    "Unconfirmed",
  );
  expect(view.detail.querySelector(".open-work")).toBeNull();
  expect(view.detail.querySelector("button")).toBeNull();
  expect(view.detail.textContent).toContain("Saved on this device");

  // Once the Hub confirms the view, the real stage and action link appear.
  fixture.set({ kept: false, current: true, phase: "live" });
  view.update(fixture.state, pub.inboxId, true);
  expect(view.detail.querySelector(".inbox-stage")?.textContent).toBe(
    "Waiting",
  );
  expect(view.detail.querySelector(".open-work")?.getAttribute("href")).toBe(
    relayHref("work", pull.workId),
  );
  view.dispose();
});

test("a personally requested review of a blocked pull renders its reason and links to Merge", async () => {
  const item: ViewerInboxItem = {
    inboxId: "pull-review:pull:github.com:1:8:head:changes-requested",
    workId: "pull:github.com:1:8",
    repoId: REPO,
    category: "review-ready",
    summary: "Changes requested: PR #8 · Fix parser",
    createdAtMs: NOW - 20 * 60_000,
  };
  const waiting: ViewerRowUpdate = {
    ...pull,
    workId: item.workId,
    state: "blocked",
    mergeReadiness: "blocked",
    requestedReviewers: ["octo"],
  };
  const { view } = await open([item], [waiting], undefined, MERGES);
  expect(view.root.querySelector(".inbox-row")?.textContent).toContain(
    "Changes requested",
  );
  expect(view.detail.querySelector(".open-work")?.getAttribute("href")).toBe(
    relayHref("merge", "pull:github.com:1:8"),
  );
  expect(view.detail.querySelector(".open-work")?.textContent).toContain(
    "Open in Merge",
  );
  view.dispose();
});

test("an action says why it waits before the evidence, and an unknown summary stays whole", async () => {
  const ready: ViewerInboxItem = {
    inboxId: "merge-ready:x",
    workId: "pull:github.com:1:5",
    repoId: REPO,
    category: "merge-ready",
    summary: "Ready to merge: PR #5 · Fix: keep the theme",
    createdAtMs: NOW - 60_000,
  };
  const { view, show, said } = await open(
    [ready, { ...ready, inboxId: "merge-ready:y", summary: "A later wording" }],
    [],
    undefined,
    MERGES,
  );
  expect(said(view.detail, "h2")).toEqual(["Merge “Fix: keep the theme”?"]);
  expect(view.detail.querySelector(".inbox-why")?.textContent).toBe(
    "Its checks and review requirements are met for this commit.",
  );
  const text = view.detail.textContent ?? "";
  expect(text.indexOf("requirements are met")).toBeLessThan(
    text.indexOf("Waiting since"),
  );
  // The bar beside a quotation belongs to an agent's words only.
  expect(view.detail.querySelector("blockquote")).toBeNull();
  expect(view.detail.querySelector("details")).toBeNull();
  show(true, "merge-ready:y");
  expect(said(view.detail, "h2")).toEqual(["A later wording"]);
  view.dispose();
});

test("Inbox and Work show a decline as literal text", async () => {
  const attemptDecline =
    "outside-scope: **Needs a decision** <img src=x> [file](https://example.com)";
  const item = {
    inboxId: "exhausted:issue:github.com:1:9:1",
    workId: "issue:github.com:1:9",
    repoId: REPO,
    category: "budget-exhausted" as const,
    summary: "No attempts remain: #9 · Retry loop",
    createdAtMs: NOW,
    attemptDecline,
  };
  const { view } = await open([item], [], item.inboxId);
  const fixture = await writesFixture();
  const row = {
    workId: item.workId,
    repoId: item.repoId,
    state: "blocked" as const,
    evidenceRevision: 1,
    updatedAtMs: NOW,
    reason: "Attempt 1 ended: failed. No attempts remain.",
    attemptDecline,
  };
  fixture.rows(row);
  const detail = new WorkDetail(
    fixture.viewer,
    new WorkActions(fixture.viewer, fixture.writes),
  );
  detail.update(fixture.state, { section: "work", workId: row.workId });
  try {
    for (const field of [
      view.detail.querySelector(".inbox-reported"),
      detail.root.querySelector(".attempt-decline"),
    ]) {
      expect(field?.textContent).toBe(attemptDecline);
      expect(field?.childElementCount).toBe(0);
    }
  } finally {
    view.dispose();
    detail.dispose();
  }
});

test("Work links what a failed follow-up already wrote, and only web addresses", async () => {
  const fixture = await writesFixture();
  const url = "https://github.com/example/app/issues/31";
  const row = {
    workId: "pull:github.com:1:7",
    repoId: REPO,
    state: "waiting" as const,
    evidenceRevision: 1,
    updatedAtMs: NOW,
    reason: "Follow-up attempt 1 failed.",
    followupWrites: [
      { what: "Filed", url },
      { what: "Commented", url: "javascript:alert(1)" },
    ],
  };
  fixture.rows(row);
  const detail = new WorkDetail(
    fixture.viewer,
    new WorkActions(fixture.viewer, fixture.writes),
  );
  detail.update(fixture.state, { section: "work", workId: row.workId });
  try {
    const written = detail.root.querySelector(".followup-writes");
    const lines = [...(written?.querySelectorAll("li") ?? [])];
    expect(lines.map((line) => line.textContent)).toEqual([
      `Filed ${url}`,
      "Commented javascript:alert(1)",
    ]);
    const links = [...(written?.querySelectorAll("a") ?? [])];
    expect(links.map((link) => link.href)).toEqual([url]);
  } finally {
    detail.dispose();
  }
});

test("a pause has one card on top of the Inbox, also without a view, until it ends", async () => {
  const { state, writes } = await writesFixture();
  const view = new InboxView(state, writes);
  const cards = (next: Partial<LiveState>) => {
    view.update({ ...state, ...next }, undefined, true);
    return [...view.root.children].flatMap(({ className, textContent }) =>
      className === "jig-pause" ? [textContent] : [],
    );
  };
  const pause = {
    sinceMs: NOW,
    cause: "storage-error",
    needs: "room",
  } as const;
  expect(cards({})).toEqual([]);
  for (const seen of [state.view, undefined]) {
    const [card, ...others] = cards({ view: seen, pause });
    expect(others).toEqual([]);
    expect(view.root.firstElementChild?.className).toBe("jig-pause");
    expect(card).toContain("Jig is paused");
    expect(card).toContain("Free space there");
  }
  expect(cards({})).toEqual([]);
});
