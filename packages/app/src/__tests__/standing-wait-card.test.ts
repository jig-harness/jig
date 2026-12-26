// Scope: the Inbox cards of the three waits that no repair round can end: what
// waits, that the pull request itself is not at fault as far as Jig knows, what
// ends the wait, and no button named that the card does not show.
import { expect, test } from "bun:test";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { inboxRank } from "../inbox-card.ts";
import { labelOf, nextOf, refOf, titleOf, whyOf } from "../inbox-words.ts";
import { until, useDocument } from "./dom.ts";
import { inbox, publication, pull } from "./inbox-fixture.ts";

useDocument();

const OPERATE = ["work.read", "work.operate"];
const row: ViewerRowUpdate = {
  ...pull,
  state: "waiting",
  url: "https://github.com/example/sample/pull/7",
};
const card = (inboxId: string, summary: string): ViewerInboxItem => ({
  ...publication,
  inboxId,
  occurrenceId: inboxId,
  workId: pull.workId,
  category: "budget-exhausted",
  summary,
});
const RED =
  "“ci: lint” also fails on main and did not pass there in time — needs a person";
const redBase = card("base-red:x", `${RED}: PR #7 · Export report`);
const unrelated = card(
  "round:x",
  "The failed check is outside the pull request's change and did not run again in time (“ci: lint”) — needs a person: PR #7 · Export report",
);
const refused = card(
  "round:y",
  "A machine refused this head and base as moved, and neither changed in time — needs a person: PR #7 · Export report",
);
const buttons = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>("button")]
    .filter((one) => !one.closest("[hidden]"))
    .map(({ textContent }) => textContent);

test.each([
  {
    wait: "red base",
    item: redBase,
    said: [
      "PR #7 / Check red on the base branch",
      "Fix “ci: lint” on main?",
      "This check fails on main too, so PR #7 waits.",
      "nothing is wrong with the pull request itself",
      "once Jig reads that the check passes on main, or when the pull request gets a new commit",
    ],
    shows: [],
  },
  {
    wait: "unrelated check",
    item: unrelated,
    said: [
      "PR #7 / Check outside the change",
      "“ci: lint” failed outside the change on “Export report”",
      "nothing is wrong with the pull request itself",
      "once Jig reads that the check ran again, or when the pull request gets a new commit",
    ],
    shows: ["Stop here"],
  },
  {
    wait: "refused comparison",
    item: refused,
    said: [
      "PR #7 / Commit or base moved",
      "Commit or base moved on “Export report”",
      "nothing is wrong with the pull request itself",
      "when the pull request gets a new commit or its base branch moves",
    ],
    shows: ["Stop here"],
  },
])(
  "the card of a $wait says what waits and what ends it",
  async ({ item, said, shows }) => {
    const { view } = await inbox(OPERATE, item, row);
    const text = view.detail.textContent ?? "";
    for (const words of said) expect(text).toContain(words);
    expect(text).not.toMatch(/Attempts spent|Retry|One more round/);
    expect(buttons(view.detail)).toEqual([...shows]);
    expect(text.includes("Stop here")).toBe(shows.length > 0);
    view.dispose();
  },
);

test.each([unrelated, refused, redBase])(
  "who may not operate the work still reads what ends the wait: $summary",
  async (item) => {
    const { view } = await inbox(["work.read"], item, row);
    const text = view.detail.textContent ?? "";
    expect(text).toContain("The wait ends by itself");
    expect(text).not.toContain("Stop here");
    expect(buttons(view.detail)).toEqual([]);
    view.dispose();
  },
);

test("one card for several pull requests speaks of all of them", () => {
  const item = card(
    "base-red:x",
    `${RED}: 12 pull requests wait, the oldest is PR #7`,
  );
  expect(refOf(item)).toBe("12 pull requests");
  expect(titleOf(item)).toBe("Fix “ci: lint” on main?");
  expect(whyOf(item)).toContain(
    "so 12 pull requests wait. As far as Jig knows, nothing is wrong with the pull requests themselves.",
  );
  expect(whyOf(item)).toContain("A new commit ends the wait of its own");
});

test("a red check without a known branch, and one of a wording this app does not know", () => {
  const unnamed = card(
    "base-red:x",
    `${RED.replace("on main", "on the base branch")}: PR #7`,
  );
  expect(titleOf(unnamed)).toBe("Fix “ci: lint” on the base branch?");
  const newer = card("base-red:x", "Something newer");
  expect(titleOf(newer)).toBe("Something newer");
  expect(labelOf(newer)).toBe("Check red on the base branch");
  expect(`${whyOf(newer)} ${nextOf(newer)}`).not.toMatch(/attempt|retry/i);
});

test("several checks outside the change are all named", () => {
  const item = card(
    "round:x",
    unrelated.summary.replace("(“ci: lint”)", "(“ci: lint”, “docs”)"),
  );
  const oneMore = `one-more-round:${pull.workId}:${"a".repeat(40)}:2`;
  expect(titleOf(item)).toBe(
    "“ci: lint”, “docs” failed outside the change on “Export report”",
  );
  expect(titleOf({ ...item, occurrenceId: oneMore })).toBe(
    "“ci: lint”, “docs” failed outside the change on “Export report”: one more round, or stop?",
  );
  expect(titleOf({ ...item, occurrenceId: oneMore }, { ask: false })).toBe(
    "“ci: lint”, “docs” failed outside the change on “Export report”",
  );
});

test.each([
  {
    name: "unrelated check",
    item: unrelated,
    plain: "“ci: lint” failed outside the change on “Export report”",
    ask: "“ci: lint” failed outside the change on “Export report”: one more round, or stop?",
  },
  {
    name: "refused comparison",
    item: refused,
    plain: "Commit or base moved on “Export report”",
    ask: "Commit or base moved on “Export report”: one more round, or stop?",
  },
])(
  "standing-wait round card ($name) matches title, words and buttons across states",
  async ({ item, plain, ask }) => {
    const oneMore = `one-more-round:${pull.workId}:${"a".repeat(40)}:2`;
    const canStartItem = { ...item, occurrenceId: oneMore };
    const listTitle = (root: HTMLElement) =>
      root.querySelector(".inbox-row .record-title")?.textContent ?? "";
    const cardTitle = (detail: HTMLElement) =>
      detail.querySelector("h2")?.textContent ?? "";

    // Can start: asks for one more round or stop.
    const canStart = await inbox(OPERATE, canStartItem, row);
    expect(listTitle(canStart.view.root)).toBe(ask);
    expect(cardTitle(canStart.view.detail)).toBe(ask);
    expect(buttons(canStart.view.detail)).toEqual([
      "One more round",
      "Stop here",
    ]);
    canStart.view.dispose();

    // None can start: plain statement, no question mark, only Stop here.
    const none = await inbox(OPERATE, item, row);
    expect(listTitle(none.view.root)).toBe(plain);
    expect(cardTitle(none.view.detail)).toBe(plain);
    expect(cardTitle(none.view.detail)).not.toContain("?");
    expect(buttons(none.view.detail)).toEqual(["Stop here"]);
    none.view.dispose();

    // Read only: plain statement, no question mark, no buttons.
    const readOnly = await inbox(["work.read"], canStartItem, row);
    expect(listTitle(readOnly.view.root)).toBe(plain);
    expect(cardTitle(readOnly.view.detail)).toBe(plain);
    expect(cardTitle(readOnly.view.detail)).not.toContain("?");
    expect(readOnly.view.detail.textContent).toContain(
      "Your access does not allow this",
    );
    expect(buttons(readOnly.view.detail)).toEqual([]);
    readOnly.view.dispose();

    // Hub paused: plain statement, paused guidance, no buttons.
    const paused = await inbox(OPERATE, canStartItem, row);
    paused.set([canStartItem], row, {
      phase: "busy",
      pause: { sinceMs: 1_700_000_000_000, cause: "storage", needs: "room" },
    });
    expect(listTitle(paused.view.root)).toBe(plain);
    expect(cardTitle(paused.view.detail)).toBe(plain);
    expect(cardTitle(paused.view.detail)).not.toContain("?");
    expect(paused.view.detail.textContent).toContain(
      "Jig is paused and takes no requests",
    );
    expect(buttons(paused.view.detail)).toEqual([]);
    paused.view.dispose();

    // Request open (recorded) and terminal (applied): plain statement, no stale round buttons.
    const acted = await inbox(OPERATE, canStartItem, row);
    await acted.press("One more round");
    await acted.press("Ask for one round");
    await until(() =>
      (acted.view.detail.textContent ?? "").includes("not applied it yet"),
    );
    expect(listTitle(acted.view.root)).toBe(plain);
    expect(cardTitle(acted.view.detail)).toBe(plain);
    expect(buttons(acted.view.detail)).toEqual(["Check outcome"]);
    acted.setOutcome("applied");
    await acted.press("Check outcome");
    await until(() =>
      (acted.view.detail.textContent ?? "").includes("Retry: applied."),
    );
    expect(listTitle(acted.view.root)).toBe(plain);
    expect(cardTitle(acted.view.detail)).toBe(plain);
    expect(acted.view.detail.textContent).toContain(
      "Jig finished this request. Check its status below.",
    );
    expect(buttons(acted.view.detail)).toEqual([]);
    acted.view.dispose();
  },
);

test("an unrelated failed check without a named check still stays state-aware", () => {
  const unnamed = card(
    "round:u",
    "The failed check is outside the pull request's change and did not run again in time — needs a person: PR #7 · Export report",
  );
  const oneMore = `one-more-round:${pull.workId}:${"a".repeat(40)}:2`;
  expect(titleOf(unnamed)).toBe(
    "A check failed outside the change on “Export report”",
  );
  expect(titleOf({ ...unnamed, occurrenceId: oneMore })).toBe(
    "A check failed outside the change on “Export report”: one more round, or stop?",
  );
  expect(titleOf({ ...unnamed, occurrenceId: oneMore }, { ask: false })).toBe(
    "A check failed outside the change on “Export report”",
  );
});

test("a red base stands beside the other handed-off work, as the Hub orders it", () => {
  expect(inboxRank(redBase)).toBe(inboxRank(unrelated));
});

test("a card whose attempts are spent keeps its words and its button", async () => {
  const spent = {
    ...card(
      "exhausted:issue:github.com:1:22:1",
      "No attempts remain: #22 · Export report",
    ),
    workId: publication.workId,
  };
  const { view } = await inbox(OPERATE, spent);
  const text = view.detail.textContent ?? "";
  expect(text).toContain("#22 / Attempts spent");
  expect(text).toContain("Try “Export report” again?");
  expect(text).toContain("No automatic attempts remain for this item.");
  expect(text).toContain("After you press Retry");
  expect(buttons(view.detail)).toContain("Retry");
  view.dispose();
});
