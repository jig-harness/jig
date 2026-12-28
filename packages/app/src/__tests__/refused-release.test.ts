// Scope: a refused publication in Inbox and Work: a question as its title, the
// reason in plain words, a Release that names its own hold and is a person's,
// and what follows it.
import { expect, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { HubActions } from "../hub-actions.ts";
import { reported } from "../inbox-card.ts";
import { until, useDocument } from "./dom.ts";
import { hello } from "./fixtures.ts";
import { held, heldRow, inbox, refusal } from "./inbox-fixture.ts";
import { writesFixture } from "./personal-fixtures.ts";

useDocument();

const OPERATE = ["work.read", "work.operate"];
const spent = `${heldRow.reason} No attempts remain.`;
const persons = {
  holdId: "hold:0123",
  kind: "hold",
  placedBy: "viewer",
} as const;

const findButton = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll("button")].find(
    ({ textContent }) => textContent === label,
  );

test("the card asks, gives the reason once, and releases its own hold beside a person's", async () => {
  const { view, press, sent } = await inbox(OPERATE, held, {
    ...heldRow,
    holds: [persons, refusal],
    reason: spent,
  });
  const text = () => view.detail.textContent ?? "";
  expect(view.detail.querySelector("h2")?.textContent).toBe(
    "Release “Export report”?",
  );
  expect(text().split("The approved branch is missing.")).toHaveLength(2);
  expect(text()).toContain("After you press Release, this hold ends");
  await press("Release");
  expect(text()).toContain("Any other hold or stop stays.");
  expect(text()).toContain(
    "No attempts remain, so this starts no new attempt.",
  );
  await press("Release it");
  await until(() => sent.length > 0);
  expect(sent).toEqual([
    ["work.release", expect.objectContaining({ holdId: refusal.holdId })],
  ]);
  view.dispose();
});

test("the card takes the reason from the item while the work has no row", () => {
  const shown = reported(held, { row: undefined, host: undefined });
  expect(shown.map(({ textContent }) => textContent)).toEqual([
    "The approved branch is missing.",
  ]);
});

test("Work offers Release and Stop to a person alone, and Retry once nothing holds spent work", async () => {
  const fixture = await writesFixture();
  const actions = new HubActions(fixture.viewer);
  const as = (principalKind: "human" | "service") => ({
    ...fixture.state,
    authority: {
      ...hello,
      principalKind,
      capabilities: OPERATE,
    } as never,
  });
  const running: ViewerRowUpdate = {
    ...heldRow,
    state: "running",
    blockerKinds: [],
    attempt: 1,
  };
  actions.update(as("service"), heldRow);
  expect(findButton(actions.root, "Release")).toBeUndefined();
  actions.update(as("service"), running);
  expect(findButton(actions.root, "Stop attempt")).toBeUndefined();
  actions.update(as("human"), running);
  expect(findButton(actions.root, "Stop attempt")).toBeDefined();

  actions.update(as("human"), heldRow);
  expect(findButton(actions.root, "Release")).toBeDefined();
  actions.update(as("human"), {
    ...heldRow,
    state: "blocked",
    blockerKinds: [],
    attempt: 1,
    reason: "The approved branch is missing. No attempts remain.",
  });
  expect(findButton(actions.root, "Release")).toBeUndefined();
  findButton(actions.root, "Retry")?.click();
  expect(actions.root.textContent).toContain("another attempt?");

  // What a merged pull request left of its issue is a person's to resume.
  const rest: ViewerRowUpdate = {
    ...heldRow,
    state: "waiting",
    blockerKinds: [],
    attempt: 1,
    reason: "Pull request #7 was merged. The rest of the issue is still open.",
  };
  actions.update(as("service"), rest);
  expect(findButton(actions.root, "Resume the rest")).toBeUndefined();
  actions.update(as("human"), rest);
  findButton(actions.root, "Resume the rest")?.click();
  expect(actions.root.textContent).toContain("the rest of this issue?");
  actions.dispose();
});

test.each<[string, Partial<ViewerRowUpdate>]>([
  ["may offer this work to a machine again", {}],
  [
    "Automatic repair rounds are exhausted",
    {
      prNumber: 42,
      reason: "On hold. The pull request used its 5 rounds without success.",
    },
  ],
  [
    "Automatic repair rounds are exhausted",
    { prNumber: 42, reason: "On hold. Two repair rounds in a row failed." },
  ],
  ["may offer another repair round", { prNumber: 42 }],
  [
    "Automatic follow-ups are exhausted",
    { state: "merged", reason: "On hold. The follow-up failed too often." },
  ],
  [
    "follow-up is already done",
    { state: "merged", reason: "On hold. Its follow-up is done." },
  ],
  ["may go on with the follow-up", { state: "merged", prNumber: 42 }],
])("a release says what follows it: %s", async (said, over) => {
  const fixture = await writesFixture();
  const actions = new HubActions(fixture.viewer);
  actions.update(fixture.state, { ...heldRow, ...over });
  findButton(actions.root, "Release")?.click();
  expect(actions.root.textContent).toContain(said);
  actions.dispose();
});
