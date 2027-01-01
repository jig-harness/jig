// Scope: the card on which a person answers an agent's question, over a live
// view held in memory: what it shows, what it sends, and what it says when the
// question ends or the Hub's reply does not come.
import { expect, test } from "bun:test";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import type { LiveViewer } from "../live-viewer.ts";
import { ViewerError, ViewerRefusal } from "../protocol.ts";
import { SentAnswers } from "../sent-answers.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW } from "./fixtures.ts";
import { inbox } from "./inbox-fixture.ts";
import { REPO, question as parked } from "./personal-fixtures.ts";

useDocument();

type Decision = NonNullable<ViewerInboxItem["decision"]>;
type Call = Decision["framing"]["call"];

const WORK = "issue:github.com:1001:12";
const DIGEST = `sha256:${"b".repeat(64)}`;
const RIGHTS = ["work.read", "work.operate"];

function asked(
  id = "question:op-1",
  framing: Partial<Decision["framing"]> = {},
  options: Partial<Call["options"][number]>[] = [],
): ViewerInboxItem {
  const base: Call["options"] = [
    { id: "A", name: "CSV", summary: "Plain rows.", pay: ["No types."] },
    { id: "B", name: "JSON", summary: "Typed rows.", pay: ["Larger files."] },
  ];
  return {
    inboxId: id,
    workId: WORK,
    repoId: REPO,
    category: "needs-decision",
    summary: "An agent asks a question: #12 · Export report",
    createdAtMs: NOW - 60_000,
    occurrenceId: id,
    questionDigest: DIGEST,
    decision: {
      occurrenceId: id,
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
          question: "Which export format should the report use?",
          options: base.map((option, index) => ({
            ...option,
            ...options[index],
          })),
          recommended: "A",
          why: "Every reader of the report opens it.",
        },
        steps: [],
        alreadyDone: "Read the exporter and its callers.",
        ...framing,
      },
    },
  };
}

const waiting: ViewerRowUpdate = {
  workId: WORK,
  repoId: REPO,
  issueKey: "12",
  title: "Export report",
  state: "waiting",
  evidenceRevision: 1,
  updatedAtMs: NOW,
  attempt: 1,
  blockerKinds: ["hold"],
  holds: [{ holdId: "question:op-1", kind: "hold", placedBy: "hub" }],
  reason: "On hold. Attempt 1 asked a person and waits for the answer.",
};

const live = { phase: "live", current: true, kept: false };

async function card(
  item = asked(),
  row = waiting,
  rights: readonly string[] = RIGHTS,
) {
  const on = await inbox(rights, item, row);
  const show = (
    items: readonly ViewerInboxItem[] = [item],
    current = row,
    over: Parameters<typeof on.set>[2] = {},
    selected?: string,
  ) => on.set(items, current, { current: true, ...over }, selected);
  show();
  const { detail, root } = on.view;
  const text = () => detail.textContent ?? "";
  const named = (label: string) =>
    [...detail.querySelectorAll("button")].find(
      ({ textContent }) => textContent === label,
    );
  const choose = (id: string) => {
    const input = detail.querySelector<HTMLInputElement>(
      `input[value="${id}"]`,
    );
    if (!input) throw new Error("No option");
    input.checked = true;
    input.dispatchEvent(new Event("change"));
  };
  const answers = () => on.sent.filter(([kind]) => kind === "work.answer");
  const list = () => root.textContent ?? "";
  return { ...on, show, text, named, choose, answers, list, detail, root };
}

test("an agent question is read-only where the viewer only reads the repository", async () => {
  const on = await card();
  try {
    const authority = { ...hello, repositories: [REPO, "example/other"] };
    on.show(undefined, undefined, {
      authority: { ...authority, operateRepositories: [REPO] },
    });
    expect(on.named("Preview answer")).toBeDefined();
    on.show(undefined, undefined, {
      authority: { ...authority, operateRepositories: ["example/other"] },
    });
    expect(on.detail.querySelector("input[type=radio]")).toBeNull();
    expect(on.named("Preview answer")).toBeUndefined();
    expect(on.text()).toContain("Your access does not allow an answer here");
  } finally {
    on.view.dispose();
  }
});

test("an answer goes to the Hub with what the card shows, and leaves a receipt that follows the work", async () => {
  const on = await card();
  expect(on.detail.querySelector("h2")?.textContent).toBe(
    "Which export format should the report use?",
  );
  expect(on.detail.querySelector(".eyebrow")?.textContent).toBe(
    "#12 / Product decision",
  );
  expect(on.detail.querySelector(".inbox-why")?.textContent).toBe(
    "Every reader of the report opens it.",
  );
  const [first] = on.detail.querySelectorAll(".answer-option");
  expect(first?.textContent).toBe("CSV SuggestedPlain rows.Costs: No types.");
  // The suggestion is marked, and nothing is chosen.
  expect(on.detail.querySelector("input:checked")).toBeNull();
  expect(on.named("Preview answer")?.disabled).toBe(true);

  on.choose("B");
  const note = on.detail.querySelector<HTMLInputElement>("input[type=text]");
  if (!note) throw new Error("No note");
  note.value = " Keep the header row. ";
  await on.press("Preview answer");
  expect(on.answers()).toEqual([]);
  expect(on.text()).toContain("Confirm your answer");
  expect(on.text()).toContain(
    "Jig records your answer and ends this question’s hold. Another attempt on #12 gets it once a machine is free and nothing else keeps the work back.",
  );
  expect(on.text()).toContain("Nothing else on the work is released.");
  expect(on.text()).toContain("Your note: Keep the header row.");
  await on.press("Send answer");
  await until(() => on.text().includes("Decision receipt"));
  expect(on.answers()).toEqual([
    [
      "work.answer",
      {
        workId: WORK,
        expectedOccurrenceId: "question:op-1",
        questionDigest: DIGEST,
        option: "B",
        note: "Keep the header row.",
        idempotencyKey: expect.stringMatching(/^[0-9a-f]{32}$/),
      },
    ],
  ]);
  // Before the feed says anything, and after it has dropped the question.
  for (const items of [[asked()], []]) {
    on.show(items);
    expect(on.list()).toContain("Recent outcomes · 1");
    expect(on.root.querySelector(".inbox-stage")?.textContent).toBe("Answered");
    expect(on.text()).toContain("You · JSON");
    expect(on.text()).not.toContain("The question changed");
    expect(on.text()).toContain("Waiting for the next attempt to start");
  }
  on.show([], { ...waiting, state: "running", attempt: 2, reason: "Runs." });
  expect(on.root.querySelector(".inbox-stage")?.textContent).toBe("Acted");
  expect(on.text()).toContain("Attempt 2 started after your answer");
  expect(on.detail.querySelector("button")).toBeNull();
  on.view.dispose();
});

test("an option that keeps the work held says so before it is sent, and after", async () => {
  const on = await card(asked(undefined, {}, [{ next: "person" }, {}]));
  expect(on.detail.querySelector(".answer-option")?.textContent).toContain(
    "Keeps the work on hold until a person releases it",
  );
  on.choose("A");
  await on.press("Preview answer");
  expect(on.text()).toContain("leaves the next step on #12 to a person");
  expect(on.text()).toContain("The hold is in your name.");
  expect(on.text()).not.toContain("Another attempt");
  await on.press("Send answer");
  await until(() => on.text().includes("Decision receipt"));
  expect(on.text()).toContain("stays on hold in your name");
  on.view.dispose();
});

test("a follow-up's question names its merged pull request, and says why it ended", async () => {
  const question = asked(undefined, {}, [{ next: "hold" }, {}]);
  const item: ViewerInboxItem = {
    ...question,
    workId: "pull:github.com:1001:7",
    decision: {
      ...(question.decision as Decision),
      receiver: `followup@${REPO}#7`,
      destination: {
        kind: "pull",
        forgeId: "github.com",
        repoId: REPO,
        pullId: "7",
        prNumber: 7,
      },
    },
  };
  const row = { ...waiting, workId: item.workId, state: "merged" as const };
  const on = await card(item, row);
  expect(on.detail.querySelector(".eyebrow")?.textContent).toBe(
    "PR #7 / Product decision",
  );
  on.choose("A");
  await on.press("Preview answer");
  expect(on.text()).toContain("keeps PR #7 on hold");
  on.show([], row);
  expect(on.text()).toContain("someone released its hold");
  expect(on.text()).not.toContain("issue");
  on.view.dispose();
});

test("another hold on the work is named in the preview", async () => {
  const on = await card(asked(), {
    ...waiting,
    holds: [
      ...(waiting.holds ?? []),
      { holdId: "freeze", kind: "hold", placedBy: "viewer" },
    ],
  });
  on.choose("A");
  await on.press("Preview answer");
  expect(on.text()).toContain("nothing starts until that is released too");
  on.view.dispose();
});

test("a double press sends one answer", async () => {
  const on = await card();
  on.choose("A");
  await on.press("Preview answer");
  const send = on.named("Send answer");
  const answer = on.holdReply();
  send?.click();
  send?.click();
  await until(() => on.answers().length > 0);
  expect(on.text()).toContain("Sending…");
  send?.click();
  answer();
  await until(() => on.text().includes("Decision receipt"));
  expect(on.answers()).toHaveLength(1);
  expect(on.list()).toContain("Recent outcomes · 1");
  on.view.dispose();
});

test("an unanswered request is sent again under the same key, also once the feed dropped the question", async () => {
  const on = await card();
  on.choose("A");
  await on.press("Preview answer");
  const lose = on.holdReply();
  await on.press("Send answer");
  await until(() => on.answers().length > 0);
  on.show([]);
  expect(on.text()).toContain("Sending…");
  lose(new ViewerError("internal-defect"));
  await until(() => on.text().includes("Outcome unknown"));
  expect(on.text()).toContain("may or may not be recorded");
  expect(on.list()).toContain("Recent outcomes · 1");
  expect(on.detail.querySelector("fieldset")?.disabled).toBe(true);
  on.holdReply()();
  await on.press("Send the same answer again");
  await until(() => on.text().includes("Decision receipt"));
  const [first, second] = on.answers();
  expect(second).toEqual(first);
  on.view.dispose();
});

test("a refused answer says why, and only an open question can be answered again", async () => {
  const on = await card();
  const tryWith = async (error: Error) => {
    if (on.named("Preview answer")) await on.press("Preview answer");
    const refuse = on.holdReply();
    await on.press("Send answer");
    refuse(error);
  };
  on.choose("B");
  await tryWith(new ViewerRefusal("effect-forbidden"));
  await until(() => on.text().includes("The question still waits."));
  expect(on.text()).toContain("dashboardApprovalHosts");
  expect(on.list()).toContain("Waits for you · 1");
  await tryWith(new ViewerRefusal("outside-scope"));
  await until(() => on.text().includes("Your access no longer allows"));
  await tryWith(new ViewerRefusal("stale-revision"));
  await until(() => on.text().includes("Jig did not take this answer"));
  expect(on.detail.querySelector("button")).toBeNull();
  const keys = on.answers().map(([, payload]) => payload.idempotencyKey);
  expect(new Set(keys).size).toBe(3);
  on.view.dispose();
});

test("an answer cannot be sent from a page that shows kept data or is not live", async () => {
  const on = await card();
  on.choose("A");
  await on.press("Preview answer");
  const send = on.named("Send answer");
  for (const over of [
    { phase: "offline", current: false },
    { phase: "catching-up", current: false },
    { phase: "busy", current: false },
    { current: false },
  ] as const) {
    on.show([asked()], waiting, over);
    expect(on.named("Send answer")?.disabled).toBe(true);
    expect(on.text()).toContain("This page is not live now");
  }
  // A press on the button that stood there before sends nothing either.
  send?.click();
  await until(() => on.text().includes("Lost connection to Jig"));
  expect(on.answers()).toEqual([]);
  on.show([asked()], waiting, { kept: true, current: false });
  expect(on.detail.querySelector("button, input")).toBeNull();
  expect(on.text()).toContain("Saved on this device.");
  on.view.dispose();
});

test("an open card says that its question ended, and does not give way to another", async () => {
  const other = asked("question:op-9", {
    call: {
      ...(asked().decision as Decision).framing.call,
      question: "Drop the old export?",
    },
  });
  const later = { ...other, createdAtMs: NOW };
  const on = await card();
  on.show([asked(), later]);
  on.choose("A");
  await on.press("Preview answer");
  on.show([later]);
  expect(on.text()).toContain("This question no longer waits for an answer.");
  expect(on.text()).toContain("its issue changed");
  expect(on.text()).not.toContain("Choose again");
  expect(on.detail.querySelector("button")).toBeNull();
  expect(on.detail.querySelector("h2")?.textContent).toContain(
    "Which export format",
  );
  on.show([later], { ...waiting, state: "closed" });
  expect(on.text()).toContain("Its issue was closed");
  // The person moves on by choosing.
  on.show([later], waiting, {}, later.inboxId);
  expect(on.detail.querySelector("h2")?.textContent).toBe(
    "Drop the old export?",
  );
  expect(on.detail.querySelector("input:checked")).toBeNull();
  on.view.dispose();
});

test("a question that a cut list leaves out stays open while its hold is in force", async () => {
  const on = await card();
  const cut = (row: ViewerRowUpdate) => {
    on.show([], row, {
      view: {
        cursor: "c",
        streamSeq: 1,
        rows: new Map([[WORK, row]]),
        inbox: new Map(),
        health: {
          quarantineActive: false,
          activeHosts: 1,
          degradedSources: ["inbox:truncated"],
          escalatedEffects: 0,
        },
      },
    });
  };
  on.choose("B");
  cut(waiting);
  expect(on.text()).not.toContain("no longer waits");
  expect(on.named("Preview answer")?.disabled).toBe(false);
  cut({ ...waiting, holds: [] });
  expect(on.text()).toContain("no longer waits");
  on.view.dispose();
});

test("a viewer without the right reads the question and gets no button", async () => {
  for (const [rights, over] of [
    [["work.read"], {}],
    [
      RIGHTS,
      {
        authority: { ...hello, principalKind: "service" } as never,
      },
    ],
  ] as const) {
    const on = await card(asked(), waiting, rights);
    on.show([asked()], waiting, over);
    expect(on.text()).toContain("Which export format");
    expect(on.text()).toContain("Costs: Larger files.");
    expect(on.text()).toContain("Your access does not allow an answer here.");
    expect(on.detail.querySelector("button, input, form")).toBeNull();
    on.view.dispose();
  }
});

test("another person's scope sees no answer of the one before", async () => {
  const on = await card();
  on.choose("A");
  await on.press("Preview answer");
  await on.press("Send answer");
  await until(() => on.text().includes("Decision receipt"));
  on.show([], waiting, { scopeEpoch: 7 });
  expect(on.list()).toContain("Recent outcomes · 0");
  on.view.dispose();
});

test("the count beside Inbox takes no answer of another scope into account, with no Inbox open", async () => {
  const state = { ...live, scopeEpoch: 1 };
  const viewer = {
    get state() {
      return state;
    },
    change: async () => ({ recordedAtMs: NOW }),
  } as unknown as LiveViewer;
  const answers = new SentAnswers(viewer);
  const item = asked();
  const [option] = item.decision?.framing.call.options ?? [];
  if (!option) throw new Error("No option");
  answers.send(item, option, "");
  await until(() => answers.settled(item));
  state.scopeEpoch = 2;
  expect(answers.settled(item)).toBe(false);
  expect(answers.all()).toEqual([]);
});

test("hostile text in every field of a question stands as text", async () => {
  const bad = (name: string) =>
    `${name} <img src=x onerror=alert(1)> [go](https://evil.example/${name}) **b** \u202e`;
  const seen = (name: string) => bad(name).replace("\u202e", "‹U+202E›");
  const option = (id: string) => ({
    id,
    name: bad(`name${id}`),
    summary: bad(`summary${id}`),
    pay: [bad(`pay${id}`)],
    keep: [bad(`keep${id}`)],
    rightWhen: bad(`when${id}`),
    obligation: bad(`must${id}`),
    tag: bad(`tag${id}`),
  });
  const item = asked(undefined, {
    class: "<b>x</b>",
    steps: [bad("step")],
    alreadyDone: bad("done"),
    facts: [{ text: bad("fact"), source: "https://evil.example/source" }],
    interplay: [{ from: bad("from"), to: bad("to"), text: bad("play") }],
    sheet: "https://evil.example/sheet",
    call: {
      id: "Q1",
      question: bad("question"),
      why: bad("why"),
      recommended: "A",
      options: [option("A"), option("B")],
    },
  });
  const on = await card(item);
  const plain = () => {
    expect(
      on.detail.querySelector(
        "img, b, code, .prose-link, a[href*='evil.example']",
      ),
    ).toBeNull();
    expect(
      on.root.querySelector("img, b:not(.count), a[href*='evil']"),
    ).toBeNull();
  };
  for (const name of ["question", "why", "step", "done", "fact", "from", "to"])
    expect(on.text()).toContain(seen(name));
  for (const name of ["name", "summary", "pay", "keep", "when", "must", "tag"])
    for (const id of ["A", "B"])
      expect(on.text()).toContain(seen(`${name}${id}`));
  expect(on.text()).toContain("<b>x</b>");
  expect(on.text()).toContain("https://evil.example/source");
  expect(on.text()).toContain("Sheet: https://evil.example/sheet");
  plain();
  on.choose("B");
  await on.press("Preview answer");
  expect(on.text()).toContain(seen("summaryB"));
  plain();
  await on.press("Send answer");
  await until(() => on.text().includes("Decision receipt"));
  expect(on.text()).toContain(`You · ${seen("nameB")}`);
  plain();
  on.view.dispose();
});

test("an agent's words that imitate the page stand apart from the page's own", async () => {
  const holds = "Keeps the work on hold until a person releases it";
  const on = await card(
    asked(undefined, { steps: [holds] }, [
      { summary: `Plain.\n${holds}`, tag: holds },
      { next: "hold" },
    ]),
  );
  /** Who says it: the lines that no bar marks as an agent's. */
  const own = () =>
    [...on.detail.querySelectorAll(".question-panel :is(small, p, li)")]
      .filter((node) => !node.closest(".agent-words"))
      .map(({ textContent }) => textContent);
  expect(own().filter((text) => text?.includes(holds))).toEqual([holds]);
  expect(on.text()).toContain("The words beside a bar are the agent’s.");
  on.choose("A");
  await on.press("Preview answer");
  expect(own().filter((text) => text?.includes(holds))).toEqual([holds]);
  expect(own().join(" ")).toContain("ends this question’s hold");
  on.view.dispose();
});

test("a decision that a drive parked keeps its comment, and the Hub gets nothing", async () => {
  const on = await card(parked, { ...waiting, workId: parked.workId });
  expect(on.text()).toContain("Note (optional, public)");
  expect(on.detail.querySelector(".question-panel")).toBeNull();
  on.choose("yes");
  await on.press("Preview answer");
  await on.press("Send as Person");
  await until(() => on.text().includes("Accepted by GitHub"));
  expect(on.github.comments.at(-1)?.body).toStartWith("answer scope: choose");
  expect(on.answers()).toEqual([]);
  on.view.dispose();
});

test("a question that the Hub sends without its text offers nothing to press", async () => {
  const { decision: _, ...bare } = asked();
  const on = await card(bare);
  expect(on.text()).toContain("sends only the oldest in full");
  expect(on.detail.querySelector("button, input")).toBeNull();
  on.view.dispose();
});
