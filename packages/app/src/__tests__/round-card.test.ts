// Scope: the Inbox card of a pull request whose repair rounds stopped: why, one
// more round, a stop, and the way to GitHub.
import { expect, test } from "bun:test";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { labelOf, nextOf, titleOf, whyOf } from "../inbox-words.ts";
import { ViewerRefusal } from "../protocol.ts";
import { hello } from "./fixtures.ts";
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

test("every state of a stopped-repair card matches its title, words and buttons", async () => {
  const listTitle = (root: HTMLElement) =>
    root.querySelector(".inbox-row .record-title")?.textContent ?? "";
  const cardTitle = (detail: HTMLElement) =>
    detail.querySelector("h2")?.textContent ?? "";

  // 1. A round can start: title asks only for the actions with buttons.
  const canStart = await inbox(OPERATE, stopped, row);
  const canStartTitle =
    "Repairs stopped on “Export report”: one more round, or stop?";
  expect(listTitle(canStart.view.root)).toBe(canStartTitle);
  expect(cardTitle(canStart.view.detail)).toBe(canStartTitle);
  expect(canStart.view.detail.textContent).toContain(
    "One more round makes Jig",
  );
  expect(canStart.view.detail.textContent).toContain(
    "Stop here ends the rounds",
  );
  expect(buttons(canStart.view.detail)).toEqual([
    "One more round",
    "Stop here",
  ]);
  expect(canStart.view.detail.textContent).not.toMatch(/take over/i);
  canStart.view.dispose();

  // 2. None can start: plain statement title, plain alternatives, only Stop here.
  const noneItem = { ...stopped, occurrenceId: stopped.inboxId };
  const none = await inbox(OPERATE, noneItem, row);
  const plainTitle = "Repairs stopped on “Export report”";
  expect(listTitle(none.view.root)).toBe(plainTitle);
  expect(cardTitle(none.view.detail)).toBe(plainTitle);
  expect(cardTitle(none.view.detail)).not.toContain("?");
  const noneText = none.view.detail.textContent ?? "";
  expect(noneText).toContain("cannot start another round");
  expect(noneText).toContain("Open the pull request on GitHub");
  expect(noneText).toContain("push a new commit");
  expect(noneText).toContain("Stop here");
  expect(noneText).not.toContain("One more round");
  expect(noneText).not.toMatch(/take over/i);
  expect(buttons(none.view.detail)).toEqual(["Stop here"]);
  none.view.dispose();

  // 3. Read only: sees what happened, no question, no buttons.
  const readOnly = await inbox(["work.read"], stopped, row);
  expect(listTitle(readOnly.view.root)).toBe(plainTitle);
  expect(cardTitle(readOnly.view.detail)).toBe(plainTitle);
  expect(cardTitle(readOnly.view.detail)).not.toContain("?");
  const readText = readOnly.view.detail.textContent ?? "";
  expect(readText).toContain("two in a row left the commit as it was");
  expect(readText).toContain("Your access does not allow this");
  expect(readText).not.toContain("One more round");
  expect(readText).not.toContain("Stop here");
  expect(readText).not.toMatch(/take over/i);
  expect(buttons(readOnly.view.detail)).toEqual([]);
  readOnly.view.dispose();

  // 4. Answer pending: in flight, recorded while listed, and receipt after drop.
  const pending = await inbox(OPERATE, stopped, row);
  const reply = pending.holdReply();
  await pending.press("One more round");
  await pending.press("Ask for one round");
  await until(() =>
    (pending.view.detail.textContent ?? "").includes("sending…"),
  );
  expect(listTitle(pending.view.root)).toBe(plainTitle);
  expect(cardTitle(pending.view.detail)).toBe(plainTitle);
  expect(cardTitle(pending.view.detail)).not.toContain("?");
  expect(pending.view.detail.textContent).toContain(
    "Your request is waiting on Jig.",
  );
  expect(buttons(pending.view.detail)).toEqual([]);

  reply();
  await until(() =>
    (pending.view.detail.textContent ?? "").includes("not applied it yet"),
  );
  expect(listTitle(pending.view.root)).toBe(plainTitle);
  expect(cardTitle(pending.view.detail)).toBe(plainTitle);
  expect(buttons(pending.view.detail)).toEqual(["Check outcome"]);

  pending.set([], row);
  await until(() =>
    (pending.view.detail.textContent ?? "").includes("You · One more round"),
  );
  expect(listTitle(pending.view.root)).toBe(plainTitle);
  expect(cardTitle(pending.view.detail)).toBe(plainTitle);
  expect(buttons(pending.view.detail)).toEqual([]);
  pending.view.dispose();

  // Saved on device (unconfirmed) also asks no question and offers no buttons.
  const kept = await inbox(OPERATE, stopped, row);
  kept.set([stopped], row, { kept: true });
  expect(listTitle(kept.view.root)).toBe(plainTitle);
  expect(cardTitle(kept.view.detail)).toBe(plainTitle);
  expect(buttons(kept.view.detail)).toEqual([]);
  kept.view.dispose();
});

test("an unread card asks to read again only when a round can start for this person", async () => {
  const unread: ViewerInboxItem = {
    ...stopped,
    summary:
      "Jig could not read enough of it from GitHub since 2026-12-24T19:20:00Z — needs a person: PR #7 · Export report",
  };
  const none = await inbox(
    OPERATE,
    { ...unread, occurrenceId: unread.inboxId },
    row,
  );
  expect(none.view.detail.querySelector("h2")?.textContent).toBe(
    "Jig could not read “Export report” in full",
  );
  expect(
    none.view.root.querySelector(".inbox-row .record-title")?.textContent,
  ).toBe("Jig could not read “Export report” in full");
  none.view.dispose();

  const readOnly = await inbox(["work.read"], unread, row);
  expect(readOnly.view.detail.querySelector("h2")?.textContent).toBe(
    "Jig could not read “Export report” in full",
  );
  expect(buttons(readOnly.view.detail)).toEqual([]);
  readOnly.view.dispose();
});

test("an item from an older Hub without newer fields shows a sensible card", async () => {
  const { occurrenceId: _occ, ...olderItem } = stopped;
  const { url: _url, reason: _reason, ...olderRow } = row;
  const { view } = await inbox(OPERATE, olderItem, olderRow);
  const title = view.detail.querySelector("h2")?.textContent ?? "";
  expect(title).toBe("Repairs stopped on “Export report”");
  expect(title).not.toContain("?");
  const text = view.detail.textContent ?? "";
  expect(text).toContain("two in a row left the commit as it was");
  expect(text).toContain("Open the pull request on GitHub");
  expect(text).toContain("push a new commit");
  expect(text).not.toMatch(/take over/i);
  expect(buttons(view.detail)).toEqual(["Stop here"]);
  view.dispose();

  const untitled: ViewerInboxItem = {
    ...olderItem,
    summary: "Two repair rounds made no progress: PR #7",
  };
  expect(titleOf(untitled)).toBe("Repairs stopped on PR #7");
  expect(titleOf({ ...untitled, occurrenceId: ONE_MORE })).toBe(
    "Repairs stopped on PR #7: one more round, or stop?",
  );

  const plain: ViewerInboxItem = {
    ...olderItem,
    summary: "Repair limit reached",
  };
  expect(titleOf(plain)).toBe("Repair limit reached");
  expect(whyOf(plain)).toContain("used all the rounds");
});

test("a lost reply stays plain and a refusal returns the buttons and question", async () => {
  const plainTitle = "Repairs stopped on “Export report”";
  const askTitle =
    "Repairs stopped on “Export report”: one more round, or stop?";

  const lost = await inbox(OPERATE, stopped, row);
  const replyLost = lost.holdReply();
  await lost.press("One more round");
  await lost.press("Ask for one round");
  replyLost(new Error("offline"));
  await until(() =>
    (lost.view.detail.textContent ?? "").includes("Repeat the same request"),
  );
  expect(lost.view.detail.querySelector("h2")?.textContent).toBe(plainTitle);
  expect(
    lost.view.root.querySelector(".inbox-row .record-title")?.textContent,
  ).toBe(plainTitle);
  expect(buttons(lost.view.detail)).toEqual(["Repeat the same request"]);
  lost.view.dispose();

  const refused = await inbox(OPERATE, stopped, row);
  const replyRefused = refused.holdReply();
  await refused.press("One more round");
  await refused.press("Ask for one round");
  await until(() =>
    (refused.view.detail.textContent ?? "").includes("sending…"),
  );
  expect(refused.view.detail.querySelector("h2")?.textContent).toBe(plainTitle);
  replyRefused(new ViewerRefusal("hub-busy"));
  await until(() =>
    (refused.view.detail.textContent ?? "").includes("Jig was busy"),
  );
  expect(refused.view.detail.querySelector("h2")?.textContent).toBe(askTitle);
  expect(
    refused.view.root.querySelector(".inbox-row .record-title")?.textContent,
  ).toBe(askTitle);
  expect(buttons(refused.view.detail)).toEqual(["One more round", "Stop here"]);
  refused.view.dispose();
});

test("stop pending, narrower repository access, and service principals ask no question", async () => {
  const plainTitle = "Repairs stopped on “Export report”";

  const stopping = await inbox(OPERATE, stopped, row);
  const reply = stopping.holdReply();
  await stopping.press("Stop here");
  await stopping.press("Stop the rounds");
  await until(() =>
    (stopping.view.detail.textContent ?? "").includes("sending…"),
  );
  expect(stopping.view.detail.querySelector("h2")?.textContent).toBe(
    plainTitle,
  );
  expect(buttons(stopping.view.detail)).toEqual([]);
  reply();
  await until(() =>
    (stopping.view.detail.textContent ?? "").includes("blocks new work"),
  );
  expect(stopping.view.detail.querySelector("h2")?.textContent).toBe(
    plainTitle,
  );
  expect(buttons(stopping.view.detail)).toEqual(["Check outcome"]);
  stopping.view.dispose();

  const otherRepo = await inbox(OPERATE, stopped, row);
  otherRepo.set([stopped], row, {
    authority: {
      ...hello,
      capabilities: [...OPERATE],
      operateRepositories: [],
    } as never,
  });
  expect(otherRepo.view.detail.querySelector("h2")?.textContent).toBe(
    plainTitle,
  );
  expect(buttons(otherRepo.view.detail)).toEqual([]);
  otherRepo.view.dispose();

  const service = await inbox(OPERATE, stopped, row);
  service.set([stopped], row, {
    authority: {
      ...hello,
      principalKind: "service",
      capabilities: [...OPERATE],
    } as never,
  });
  expect(service.view.detail.querySelector("h2")?.textContent).toBe(plainTitle);
  expect(buttons(service.view.detail)).toEqual([]);
  service.view.dispose();
});

test("no stopped-repair reason asks to take over a pull request", () => {
  for (const lead of [
    "Two repair rounds made no progress",
    "Repair limit reached — needs a person",
    "Machines find it held or closed, Jig does not — needs a person",
    "The checks did not finish in time — needs a person",
    "The reviewer did not report in time — needs a person",
    "Jig did not get enough evidence in time — needs a person",
    "Jig could not read enough of it from GitHub since 2026-12-24T19:20:00Z — needs a person",
    "The failed check is outside the pull request's change and did not run again in time (“ci: lint”) — needs a person",
    "A machine refused this head and base as moved, and neither changed in time — needs a person",
    "Something newer",
  ]) {
    for (const occurrenceId of [ONE_MORE, stopped.inboxId, undefined]) {
      const item: ViewerInboxItem = {
        ...stopped,
        summary: `${lead}: PR #7 · Export report`,
        ...(occurrenceId === undefined ? {} : { occurrenceId }),
      };
      if (occurrenceId === undefined)
        delete (item as { occurrenceId?: string }).occurrenceId;
      for (const ask of [true, false]) {
        const joined = `${titleOf(item, { ask })} ${whyOf(item)} ${nextOf(item)}`;
        expect(joined).not.toMatch(/take over/i);
      }
    }
  }
});

test("Hub paused hides round buttons, states the pause, and asks a plain title until recovery", async () => {
  const plainTitle = "Repairs stopped on “Export report”";
  const askTitle =
    "Repairs stopped on “Export report”: one more round, or stop?";
  const listTitle = (root: HTMLElement) =>
    root.querySelector(".inbox-row .record-title")?.textContent ?? "";
  const cardTitle = (detail: HTMLElement) =>
    detail.querySelector("h2")?.textContent ?? "";

  const live = await inbox(OPERATE, stopped, row);
  expect(cardTitle(live.view.detail)).toBe(askTitle);
  expect(buttons(live.view.detail)).toEqual(["One more round", "Stop here"]);

  live.set([stopped], row, {
    phase: "busy",
    pause: {
      sinceMs: 1_700_000_000_000,
      cause: "storage-error",
      needs: "room",
    },
  });
  expect(live.view.root.textContent).toContain("Jig is paused");
  expect(listTitle(live.view.root)).toBe(plainTitle);
  expect(cardTitle(live.view.detail)).toBe(plainTitle);
  expect(cardTitle(live.view.detail)).not.toContain("?");
  expect(live.view.detail.textContent).toContain(
    "Jig is paused and takes no requests until it recovers.",
  );
  expect(buttons(live.view.detail)).toEqual([]);

  // Recovery restores the question, guidance, and buttons.
  live.set([stopped], row, { phase: "live", pause: undefined });
  expect(listTitle(live.view.root)).toBe(askTitle);
  expect(cardTitle(live.view.detail)).toBe(askTitle);
  expect(buttons(live.view.detail)).toEqual(["One more round", "Stop here"]);
  live.view.dispose();
});

test.each([
  ["applied", "Retry: applied."],
  ["rejected", "Retry: rejected. Review the latest evidence."],
  ["expired", "Retry: expired without taking effect."],
  ["superseded", "Retry: replaced by a later change."],
] as const)(
  "a recorded round request that reaches %s while still listed keeps buttons suppressed until occurrence changes",
  async (outcome, statusText) => {
    const plainTitle = "Repairs stopped on “Export report”";
    const askTitle =
      "Repairs stopped on “Export report”: one more round, or stop?";
    const listTitle = (root: HTMLElement) =>
      root.querySelector(".inbox-row .record-title")?.textContent ?? "";
    const cardTitle = (detail: HTMLElement) =>
      detail.querySelector("h2")?.textContent ?? "";

    const one = await inbox(OPERATE, stopped, row);
    await one.press("One more round");
    await one.press("Ask for one round");
    await until(() =>
      (one.view.detail.textContent ?? "").includes("not applied it yet"),
    );
    expect(buttons(one.view.detail)).toEqual(["Check outcome"]);

    one.setOutcome(outcome);
    await one.press("Check outcome");
    await until(() => (one.view.detail.textContent ?? "").includes(statusText));

    expect(listTitle(one.view.root)).toBe(plainTitle);
    expect(cardTitle(one.view.detail)).toBe(plainTitle);
    expect(cardTitle(one.view.detail)).not.toContain("?");
    expect(one.view.detail.textContent).toContain(
      "Jig finished this request. Check its status below.",
    );
    expect(one.view.detail.textContent).toContain(statusText);
    expect(buttons(one.view.detail)).toEqual([]);

    // Still listed with the same occurrence after another feed tick: stays suppressed.
    one.set([stopped], row, { dataVersion: 2 });
    expect(listTitle(one.view.root)).toBe(plainTitle);
    expect(cardTitle(one.view.detail)).toBe(plainTitle);
    expect(buttons(one.view.detail)).toEqual([]);

    // A new commit changes the occurrence: card asks again with fresh buttons.
    const next = ONE_MORE.replace("a".repeat(40), "b".repeat(40));
    one.set([{ ...stopped, occurrenceId: next }], row, { dataVersion: 3 });
    expect(listTitle(one.view.root)).toBe(askTitle);
    expect(cardTitle(one.view.detail)).toBe(askTitle);
    expect(buttons(one.view.detail)).toEqual(["One more round", "Stop here"]);
    one.view.dispose();
  },
);

test("a stop reflected in the row while the item is still listed keeps buttons suppressed until the item leaves and returns", async () => {
  const plainTitle = "Repairs stopped on “Export report”";
  const askTitle =
    "Repairs stopped on “Export report”: one more round, or stop?";
  const listTitle = (root: HTMLElement) =>
    root.querySelector(".inbox-row .record-title")?.textContent ?? "";
  const cardTitle = (detail: HTMLElement) =>
    detail.querySelector("h2")?.textContent ?? "";

  const one = await inbox(OPERATE, stopped, row);
  await one.press("Stop here");
  await one.press("Stop the rounds");
  await until(() =>
    (one.view.detail.textContent ?? "").includes("blocks new work"),
  );
  expect(buttons(one.view.detail)).toEqual(["Check outcome"]);

  // Feed reflects the stop in the Work row while the Inbox item is still listed.
  one.set([stopped], { ...row, blockerKinds: ["stopped"] }, { dataVersion: 2 });
  expect(listTitle(one.view.root)).toBe(plainTitle);
  expect(cardTitle(one.view.detail)).toBe(plainTitle);
  expect(one.view.detail.textContent).toContain(
    "Jig finished this request. Check its status below.",
  );
  expect(one.view.detail.textContent).toContain("Stop: applied.");
  expect(buttons(one.view.detail)).toEqual([]);

  // Item leaves the Inbox (moves to Recent outcomes), then later returns fresh.
  one.set([], { ...row, blockerKinds: ["stopped"] }, { dataVersion: 3 });
  await until(() =>
    (one.view.detail.textContent ?? "").includes("You · Stop here"),
  );
  expect(buttons(one.view.detail)).toEqual([]);

  one.set([stopped], row, { dataVersion: 4 });
  expect(listTitle(one.view.root)).toBe(askTitle);
  expect(cardTitle(one.view.detail)).toBe(askTitle);
  expect(buttons(one.view.detail)).toEqual(["One more round", "Stop here"]);
  one.view.dispose();
});

test("a stop already reflected in the row when the reply arrives, and switching cards while settled, keep buttons suppressed", async () => {
  const plainTitle = "Repairs stopped on “Export report”";
  const listTitle = (root: HTMLElement) =>
    [...root.querySelectorAll<HTMLElement>(".inbox-row .record-title")].find(
      (node) => node.dataset.focus === stopped.inboxId,
    )?.textContent ?? "";
  const cardTitle = (detail: HTMLElement) =>
    detail.querySelector("h2")?.textContent ?? "";

  const one = await inbox(OPERATE, stopped, row);
  const reply = one.holdReply();
  await one.press("Stop here");
  await one.press("Stop the rounds");
  await until(() => (one.view.detail.textContent ?? "").includes("sending…"));
  // Row reflects the stop while the request is still in flight.
  one.set(
    [stopped, publication],
    { ...row, blockerKinds: ["stopped"] },
    { dataVersion: 2 },
    stopped.inboxId,
  );
  reply();
  await until(() =>
    (one.view.detail.textContent ?? "").includes("Stop: applied."),
  );
  expect(listTitle(one.view.root)).toBe(plainTitle);
  expect(cardTitle(one.view.detail)).toBe(plainTitle);
  expect(one.view.detail.textContent).toContain(
    "Jig finished this request. Check its status below.",
  );
  expect(buttons(one.view.detail)).toEqual([]);

  // Switching to another item and back keeps the settled state intact while still listed.
  one.set(
    [stopped, publication],
    { ...row, blockerKinds: ["stopped"] },
    { dataVersion: 3 },
    publication.inboxId,
  );
  one.set(
    [stopped, publication],
    { ...row, blockerKinds: ["stopped"] },
    { dataVersion: 4 },
    stopped.inboxId,
  );
  expect(cardTitle(one.view.detail)).toBe(plainTitle);
  expect(one.view.detail.textContent).toContain("Stop: applied.");
  expect(buttons(one.view.detail)).toEqual([]);
  one.view.dispose();
});
