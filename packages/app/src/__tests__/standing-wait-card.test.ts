// Scope: the Inbox cards of the three waits that no repair round can end: what
// waits, that the pull request itself is not at fault as far as Jig knows, what
// ends the wait, and no button named that the card does not show.
import { expect, test } from "bun:test";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { inboxRank } from "../inbox-card.ts";
import { labelOf, nextOf, refOf, titleOf, whyOf } from "../inbox-words.ts";
import { useDocument } from "./dom.ts";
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
const conflictGone = card(
  "round:z",
  "GitHub reported a conflict on this head and base, but Jig found none, and neither changed in time — needs a person: PR #7 · Export report",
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
      "PR #7 / Comparison refused",
      "Comparison refused on “Export report”: a machine reported a move",
      "nothing is wrong with the pull request itself",
      "when the pull request gets a new commit or its base branch moves",
    ],
    shows: ["Stop here"],
  },
  {
    wait: "conflict gone",
    item: conflictGone,
    said: [
      "PR #7 / Conflict not reproduced",
      "Conflict not reproduced on “Export report”: a machine found none",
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

test.each([unrelated, refused, conflictGone, redBase])(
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
  expect(titleOf(item)).toBe(
    "“ci: lint”, “docs” failed outside the change on “Export report”",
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

test.each([
  {
    name: "unrelated check",
    item: unrelated,
    label: "Check outside the change",
    title: "“ci: lint” failed outside the change on “Export report”",
  },
  {
    name: "unrelated check without check name",
    item: card(
      "round:u",
      "The failed check is outside the pull request's change and did not run again in time — needs a person: PR #7 · Export report",
    ),
    label: "Check outside the change",
    title: "A check failed outside the change on “Export report”",
  },
  {
    name: "refused comparison",
    item: refused,
    label: "Comparison refused",
    title: "Comparison refused on “Export report”: a machine reported a move",
  },
  {
    name: "conflict gone",
    item: conflictGone,
    label: "Conflict not reproduced",
    title: "Conflict not reproduced on “Export report”: a machine found none",
  },
])(
  "standing-wait round card ($name) uses a plain statement title in every state",
  async ({ name, item, label, title }) => {
    const oneMore = `one-more-round:${pull.workId}:${"a".repeat(40)}:2`;
    for (const [capabilities, shown] of [
      [OPERATE, { ...item, occurrenceId: oneMore }],
      [OPERATE, item],
      [["work.read"], { ...item, occurrenceId: oneMore }],
    ] as const) {
      const { view } = await inbox(capabilities, shown, row);
      const rowText = view.root.querySelector(".inbox-row")?.textContent ?? "";
      const eyebrow = view.detail.querySelector(".eyebrow")?.textContent ?? "";
      const heading = view.detail.querySelector("h2")?.textContent ?? "";
      const rowTitle =
        view.root.querySelector(".inbox-row .record-title")?.textContent ?? "";
      const guidance =
        view.detail.querySelector(".inbox-guidance")?.textContent ?? "";
      expect(labelOf(shown)).toBe(label);
      expect(rowText).toContain(`PR #7 · ${label}`);
      expect(eyebrow).toBe(`PR #7 / ${label}`);
      expect(rowTitle).toBe(title);
      expect(heading).toBe(title);
      expect(heading).not.toContain("?");
      expect(guidance).not.toContain("One more round");
      expect(guidance).not.toContain("Stop here");
      expect(view.detail.textContent).not.toMatch(/take over/i);
      if (name === "refused comparison") {
        expect(rowText).not.toMatch(/commit or base moved/i);
        expect(eyebrow).not.toMatch(/commit or base moved/i);
        expect(heading).not.toMatch(/commit or base moved/i);
      }
      view.dispose();
    }
  },
);
