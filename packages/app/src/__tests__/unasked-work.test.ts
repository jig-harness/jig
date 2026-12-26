// Scope: where the Inbox names work that has no item of its own: beside the
// card of a red base what only waits behind it, and under "Needs your answer"
// what a person has to decide.
import { expect, test } from "bun:test";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { InboxView } from "../inbox-view.ts";
import { relayHref } from "../routes.ts";
import { unaskedWork } from "../unasked-work.ts";
import { useDocument } from "./dom.ts";
import { publication, pull } from "./inbox-fixture.ts";
import { writesFixture } from "./personal-fixtures.ts";

useDocument();

const RED =
  "The failed check also fails on the base branch and did not pass there in time, so a person takes over.";
const waiting = (
  prNumber: number,
  over: Partial<ViewerRowUpdate> = {},
): ViewerRowUpdate => ({
  ...pull,
  workId: `pull:github.com:1001:${prNumber}`,
  prNumber,
  title: `Change ${prNumber}`,
  state: "waiting",
  blockerKinds: ["human-decision", "ci-failing"],
  reason: `${RED} Waiting for a failed check to be repaired.`,
  ...over,
});
const card: ViewerInboxItem = {
  ...publication,
  inboxId: "base-red:x",
  occurrenceId: "base-red:x",
  workId: waiting(7).workId,
  category: "budget-exhausted",
  summary:
    "“ci: lint” also fails on main and did not pass there in time — needs a person: 3 pull requests wait, the oldest is PR #7",
};

async function shown(
  rows: readonly ViewerRowUpdate[],
  items: readonly ViewerInboxItem[] = [card],
) {
  const fixture = await writesFixture();
  const { view: seen } = fixture.state;
  if (!seen) throw new Error("No view");
  const live = {
    ...seen,
    rows: new Map(rows.map((row) => [row.workId, row])),
    inbox: new Map(items.map((item) => [item.inboxId, item])),
  };
  fixture.set({ view: live });
  const view = new InboxView(fixture.state, fixture.writes);
  view.update(fixture.state, undefined, true);
  const group = (title: string) => {
    const section = [...view.root.querySelectorAll("section")].find((one) =>
      one.querySelector("h2")?.textContent?.startsWith(title),
    );
    return {
      heading: section?.querySelector("h2")?.textContent,
      line: section?.querySelector("p.inbox-unasked, .inbox-unasked p")
        ?.textContent,
      links: [...(section?.querySelectorAll(".inbox-unasked a") ?? [])].map(
        (node) => [node.textContent, node.getAttribute("href")],
      ),
    };
  };
  const answer = group("Needs your answer");
  const action = group("Needs your action");
  view.dispose();
  return { answer, action, unasked: unaskedWork(live) };
}

const ids = (rows: readonly ViewerRowUpdate[]) =>
  rows.map(({ prNumber }) => prNumber);

test("pull requests that only wait behind a red base are named beside its card", async () => {
  const { answer, action, unasked } = await shown([
    waiting(7),
    waiting(8),
    waiting(9),
  ]);
  expect(answer.line).toBeUndefined();
  expect(action).toEqual({
    heading: "Needs your action · 1",
    line: "2 more pull requests wait for a check that is red on the base branch. There is nothing to press for them.",
    links: [
      ["Change 8", relayHref("work", waiting(8).workId)],
      ["Change 9", relayHref("work", waiting(9).workId)],
    ],
  });
  // The count in the navigation takes these.
  expect(unasked.decisions).toEqual([]);
});

test("a single one behind the card has its way to Work", async () => {
  const { answer, action } = await shown([waiting(7), waiting(8)]);
  expect(answer.line).toBeUndefined();
  expect(action.line).toBe(
    "“Change 8” also waits for a check that is red on the base branch. There is nothing to press for it. Open it in Work",
  );
});

test.each([
  "a person’s decision",
  "requested changes",
  // Without them the Hub does not know of any other wait.
  "fresh facts from GitHub",
])(
  "a second wait, for %s, stays under what needs an answer",
  async (second) => {
    const reason = `${RED} Waiting for ${second}. Waiting for a failed check to be repaired.`;
    const { answer, action, unasked } = await shown([
      // The card of the red base does not speak for this second wait either.
      waiting(7, { reason }),
      waiting(8, { reason }),
      waiting(9),
    ]);
    expect(answer.line).toBe(
      "2 items in Work wait for a person, and Jig sends no question for them.",
    );
    expect(answer.links.map(([name]) => name)).toEqual([
      "Change 7",
      "Change 8",
    ]);
    expect(action.links.length).toBe(1);
    expect(ids(unasked.decisions)).toEqual([7, 8]);
    expect(ids(unasked.behindBase)).toEqual([9]);
  },
);

test("only a red-base card of the same repository shares its wait", async () => {
  const other = await shown([waiting(8, { repoId: "example/other" })]);
  expect(ids(other.unasked.decisions)).toEqual([8]);
  const alone = await shown([waiting(8)], []);
  expect(ids(alone.unasked.decisions)).toEqual([8]);
});

test("a wait that the row does not name counts as one for a person", async () => {
  const { reason: _reason, ...unexplained } = waiting(9);
  const { unasked } = await shown([
    waiting(8, { reason: "Waiting for a failed check to be repaired." }),
    unexplained,
  ]);
  expect(ids(unasked.decisions)).toEqual([8, 9]);
});

test("one with an Inbox item of its own is named by that item only", async () => {
  const own = {
    ...publication,
    workId: waiting(8).workId,
  };
  const { unasked } = await shown([waiting(7), waiting(8)], [card, own]);
  expect(unasked).toEqual({ decisions: [], behindBase: [] });
});
