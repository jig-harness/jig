// Scope: the Inbox card of a pull request whose repair rounds stopped: why, one
// more round, a stop, and the way to GitHub.
import { expect, test } from "bun:test";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { labelOf, titleOf, whyOf } from "../inbox-words.ts";
import { until, useDocument } from "./dom.ts";
import { inbox, pull, publication } from "./inbox-fixture.ts";

useDocument();

const OPERATE = ["work.read", "work.operate"];
const ONE_MORE = `one-more-round:${pull.workId}:${"a".repeat(40)}:2`;
const stopped: ViewerInboxItem = {
  ...publication,
  inboxId: `round:${pull.workId}:2:no-progress`,
  occurrenceId: ONE_MORE,
  workId: pull.workId,
  category: "budget-exhausted",
  summary: "Two repair rounds made no progress: PR #7 · Export report",
};
const row: ViewerRowUpdate = {
  ...pull,
  state: "waiting",
  url: "https://github.com/example/sample/pull/7",
  reason: "Two repair rounds in a row left the commit as it was.",
};
const buttons = (root: HTMLElement) =>
  [...root.querySelectorAll<HTMLElement>("button")]
    .filter((one) => !one.closest("[hidden]"))
    .map(({ textContent }) => textContent);

test("the card says why the rounds stopped, what the last one said, and links to GitHub", async () => {
  const { view } = await inbox(
    OPERATE,
    { ...stopped, attemptDecline: "outside-scope: The fix is elsewhere." },
    row,
  );
  const text = view.detail.textContent ?? "";
  expect(text).toContain("because two in a row left the commit as it was");
  expect(text).toContain(row.reason as string);
  expect(text).toContain(
    "The last round said: outside-scope: The fix is elsewhere.",
  );
  expect(
    [...view.detail.querySelectorAll("a")]
      .find(({ textContent }) => textContent?.startsWith("Open the pull"))
      ?.getAttribute("href"),
  ).toBe(row.url as string);
  expect(buttons(view.detail)).toEqual(["One more round", "Stop here"]);
  view.dispose();
});

test.each([
  ["Two repair rounds made no progress", "two in a row"],
  ["Repair limit reached — needs a person", "used all the rounds"],
  [
    "Machines find it held or closed, Jig does not — needs a person",
    "held or closed on GitHub",
  ],
  ["The checks did not finish in time — needs a person", "checks of this"],
  ["The reviewer did not report in time — needs a person", "the reviewer of"],
  [
    "Jig did not get enough evidence in time — needs a person",
    "could not read enough of this pull request from GitHub in time, so it cannot tell whether a repair is needed until it reads the pull request again.",
  ],
  [
    "The failed check is outside the pull request's change and did not run again in time (“gates”) — needs a person",
    "cause outside this pull request",
  ],
  [
    "A machine refused this head and base as moved, and neither changed in time — needs a person",
    "machine found that this commit or its base had moved",
  ],
  [
    "Every machine needs an update before one can repair its conflict — needs a person",
    "whoever runs one has to install it",
  ],
  [
    "No machine took the repair round that is due — needs a person",
    "has to free or connect one",
  ],
  ["Something newer", "Jig recorded no reason"],
])("%s has a sentence of its own", (lead, said) => {
  expect(whyOf({ ...stopped, summary: `${lead}: PR #7 · Export` })).toContain(
    said,
  );
});

test("a pull request that Jig could not read enough of says since when", async () => {
  const unread = {
    ...stopped,
    summary:
      "Jig could not read enough of it from GitHub since 2026-12-24T19:20:00Z — needs a person: PR #7 · Export report",
  };
  expect(titleOf(unread)).toBe("Read “Export report” again?");
  expect(labelOf(unread)).toBe("Not fully read from GitHub");
  expect(whyOf(unread)).toMatch(
    /could not read enough of this pull request from GitHub since 2026-12-24 19:20 UTC, .*until it reads the pull request again\.$/,
  );
  const { view } = await inbox(OPERATE, unread, row);
  expect(buttons(view.detail)).toEqual(["One more round", "Stop here"]);
  expect(view.detail.textContent).toContain(
    "read the pull request from GitHub again",
  );
  view.dispose();
});

test.each([
  ["Jig did not get enough evidence in time", "in time"],
  [
    "Jig could not read enough of it from GitHub since 2026-12-24T19:20:00Z",
    "since 2026-12-24 19:20 UTC",
  ],
])(
  "%s: the card claims nothing about earlier repairs, which may have failed",
  async (lead, when) => {
    // Two rounds had already failed when the reads began to lack evidence.
    const unread = {
      ...stopped,
      summary: `${lead} — needs a person: PR #7 · Export report`,
      attemptDecline: "outside-scope: The fix is elsewhere.",
    };
    // The whole text, so that no claim in other words can join it.
    const why = `Jig could not read enough of this pull request from GitHub ${when}, so it cannot tell whether a repair is needed until it reads the pull request again.`;
    expect(whyOf(unread)).toBe(why);
    const { view } = await inbox(OPERATE, unread, {
      ...row,
      reason:
        "Jig did not get enough evidence in time, so a person takes over.",
    });
    const text = view.detail.textContent ?? "";
    expect(text).toContain(why);
    expect(text).toContain("The last round said: outside-scope");
    expect(text).not.toMatch(/rounds stopped|repair failed|for that reason/i);
    view.dispose();
  },
);

test("one more round asks first, then names the commit and attempt shown", async () => {
  const { view, press, sent, set } = await inbox(OPERATE, stopped, row);
  await press("One more round");
  expect(sent).toEqual([]);
  expect(view.detail.textContent).toContain("exactly one more repair round");
  await press("Ask for one round");
  await until(() => sent.length > 0);
  expect(sent).toEqual([
    ["work.retry", expect.objectContaining({ expectedInboxId: ONE_MORE })],
  ]);
  set([], row);
  await until(() =>
    (view.detail.textContent ?? "").includes("You · One more round"),
  );
  view.dispose();
});

// A push gives the card a new request name alone: its ID holds the attempt and
// the reason, and its row gets no new revision without an offer.
test.each([
  ["Repair limit reached — needs a person", "round-limit"],
  ["Two repair rounds made no progress", "no-progress"],
  [
    "Machines find it held or closed, Jig does not — needs a person",
    "refused-at-source",
  ],
])(
  "%s: a question about one commit asks nothing for the next one",
  async (lead, reason) => {
    const card = {
      ...stopped,
      inboxId: `round:${pull.workId}:2:${reason}`,
      summary: `${lead}: PR #7 · Export report`,
    };
    const next = ONE_MORE.replace("a".repeat(40), "b".repeat(40));
    const { view, press, sent, set } = await inbox(OPERATE, card, row);
    const click = (label: string) =>
      [...view.detail.querySelectorAll("button")]
        .find(({ textContent }) => textContent === label)
        ?.click();
    await press("One more round");
    const why = view.detail.querySelector("input");
    if (why) why.value = "The last commit was nearly right";
    const send = [...view.detail.querySelectorAll("button")].find(
      ({ textContent }) => textContent === "Ask for one round",
    );
    expect(send).toBeDefined();
    set([{ ...card, occurrenceId: next }], row);
    send?.click();
    click("Ask for one round");
    await Bun.sleep(0);
    expect(sent).toEqual([]);
    expect(buttons(view.detail)).toEqual(["One more round", "Stop here"]);
    const said = () => view.detail.querySelector("[role=status]")?.textContent;
    expect(said()).toContain("A new commit was pushed");
    // Asked again, the question is about the commit the card shows now.
    await press("One more round");
    expect(said()).toBe("");
    expect(view.detail.querySelector("input")?.value).toBe(
      "The last commit was nearly right",
    );
    await press("Ask for one round");
    await until(() => sent.length > 0);
    expect(sent).toEqual([
      ["work.retry", expect.objectContaining({ expectedInboxId: next })],
    ]);
    view.dispose();
  },
);

test("a push that also changes the row says why the question closed", async () => {
  const { view, press, sent, set } = await inbox(OPERATE, stopped, row);
  await press("One more round");
  const why = view.detail.querySelector("input");
  if (why) why.value = "Nearly right";
  const next = ONE_MORE.replace("a".repeat(40), "b".repeat(40));
  set([{ ...stopped, occurrenceId: next }], { ...row, evidenceRevision: 2 });
  expect(buttons(view.detail)).toEqual(["One more round", "Stop here"]);
  expect(view.detail.textContent).toContain("A new commit was pushed");
  expect(sent).toEqual([]);
  await press("One more round");
  expect(view.detail.querySelector("input")?.value).toBe("Nearly right");
  view.dispose();
});

test("stop here stops the whole drive", async () => {
  const { view, press, sent } = await inbox(OPERATE, stopped, row);
  await press("Stop here");
  expect(view.detail.textContent).toContain("releases the stop in Work");
  await press("Stop the rounds");
  await until(() => sent.length > 0);
  expect(sent).toEqual([
    [
      "work.stop",
      expect.objectContaining({ workId: pull.workId, scope: "drive" }),
    ],
  ]);
  view.dispose();
});

test("a question about a stop stays open when a new commit comes", async () => {
  const { view, press, sent, set } = await inbox(OPERATE, stopped, row);
  await press("Stop here");
  set([{ ...stopped, occurrenceId: `${ONE_MORE}:next` }], row);
  expect(view.detail.textContent).not.toContain("A new commit was pushed");
  await press("Stop the rounds");
  await until(() => sent.length > 0);
  expect(sent.map(([kind]) => kind)).toEqual(["work.stop"]);
  view.dispose();
});

test("a card that no round can follow offers only the stop", async () => {
  const { view } = await inbox(
    OPERATE,
    { ...stopped, occurrenceId: stopped.inboxId },
    row,
  );
  expect(buttons(view.detail)).toEqual(["Stop here"]);
  expect(view.detail.textContent).toContain("cannot start another round");
  view.dispose();
});

test("who may not operate the work sees the card without the buttons", async () => {
  const { view } = await inbox(["work.read"], stopped, row);
  expect(view.detail.textContent).toContain("two in a row");
  expect(view.detail.textContent).toContain("Your access does not allow this");
  expect(buttons(view.detail)).toEqual([]);
  view.dispose();
});
