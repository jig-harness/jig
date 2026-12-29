// Scope: the Inbox card of a pull request whose repair rounds stopped: why, one
// more round, a stop, and the way to GitHub.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { HubActions } from "../hub-actions.ts";
import { labelOf, nextOf, titleOf, whyOf } from "../inbox-words.ts";
import { ViewerError, ViewerRefusal } from "../protocol.ts";
import { until, useDocument } from "./dom.ts";
import { inbox, pull, publication } from "./inbox-fixture.ts";
import { writesFixture } from "./personal-fixtures.ts";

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
    "Every machine needs an update before it can take this — needs a person",
    "whoever runs one has to install it",
  ],
  [
    "No runner allowed by dispatch.allowed_providers serves this — needs a person",
    "dispatch.allowed_providers",
  ],
  [
    "Jig could not use base-branch settings — needs a person",
    ".config/jig.yaml",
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
  expect(titleOf(unread)).toBe("Jig could not read “Export report” in full");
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
    expect(titleOf(unread)).toBe("Jig could not read “Export report” in full");
    expect(labelOf(unread)).toBe("Not fully read from GitHub");
    expect(whyOf(unread)).toBe(why);
    const { view } = await inbox(OPERATE, unread, {
      ...row,
      reason:
        "Jig did not get enough evidence in time, so a person takes over.",
    });
    const rowText = view.root.querySelector(".inbox-row")?.textContent ?? "";
    const text = view.detail.textContent ?? "";
    expect(
      view.root.querySelector(".inbox-row .record-title")?.textContent,
    ).toBe("Jig could not read “Export report” in full");
    expect(rowText).toContain("PR #7 · Not fully read from GitHub");
    expect(rowText).not.toMatch(/repairs stopped|repair handed off/i);
    expect(view.detail.querySelector("h2")?.textContent).toBe(
      "Jig could not read “Export report” in full",
    );
    expect(view.detail.querySelector(".eyebrow")?.textContent).toBe(
      "PR #7 / Not fully read from GitHub",
    );
    expect(text).toContain(why);
    expect(text).toContain("The last round said: outside-scope");
    expect(text).not.toMatch(
      /rounds stopped|repairs stopped|repair handed off|repair failed|for that reason/i,
    );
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

const PLAIN_TITLE = "Repairs stopped on “Export report”";
const CAN_START_SENTENCE =
  "Open the pull request on GitHub, push a new commit, or ask Jig to read the pull request from GitHub again and, if this commit still needs a repair, offer exactly one more round. Stopping ends the rounds until a person releases the stop in Work.";
const NONE_CAN_START_SENTENCE =
  "Jig cannot start another round as things stand. Open the pull request on GitHub, push a new commit, or stop the rounds until a person releases the stop in Work.";
const READ_ONLY_SENTENCE =
  "Your access does not allow this here. Someone who may act on this repository has to.";

test.each([
  {
    state: "a round can start",
    capabilities: OPERATE,
    item: stopped,
    act: async () => undefined,
    title: PLAIN_TITLE,
    sentence: CAN_START_SENTENCE,
    controls: ["One more round", "Stop here"],
  },
  {
    state: "none can start",
    capabilities: OPERATE,
    item: { ...stopped, occurrenceId: stopped.inboxId },
    act: async () => undefined,
    title: PLAIN_TITLE,
    sentence: NONE_CAN_START_SENTENCE,
    controls: ["Stop here"],
  },
  {
    state: "read only",
    capabilities: ["work.read"],
    item: stopped,
    act: async () => undefined,
    title: PLAIN_TITLE,
    sentence: READ_ONLY_SENTENCE,
    controls: [],
  },
  {
    state: "answer pending (sending)",
    capabilities: OPERATE,
    item: stopped,
    act: async (card: Awaited<ReturnType<typeof inbox>>) => {
      card.holdReply();
      await card.press("One more round");
      await card.press("Ask for one round");
      await until(() =>
        (card.view.detail.textContent ?? "").includes("sending…"),
      );
    },
    title: PLAIN_TITLE,
    sentence: CAN_START_SENTENCE,
    controls: ["One more round", "Stop here"],
  },
  {
    state: "answer pending (unknown)",
    capabilities: OPERATE,
    item: stopped,
    act: async (card: Awaited<ReturnType<typeof inbox>>) => {
      const reply = card.holdReply();
      await card.press("One more round");
      await card.press("Ask for one round");
      reply(new Error("offline"));
      await until(() =>
        (card.view.detail.textContent ?? "").includes(
          "Repeat the same request",
        ),
      );
    },
    title: PLAIN_TITLE,
    sentence: CAN_START_SENTENCE,
    controls: ["One more round", "Stop here", "Repeat the same request"],
  },
  {
    state: "answer pending (recorded)",
    capabilities: OPERATE,
    item: stopped,
    act: async (card: Awaited<ReturnType<typeof inbox>>) => {
      await card.press("One more round");
      await card.press("Ask for one round");
      await until(() =>
        (card.view.detail.textContent ?? "").includes("not applied it yet"),
      );
    },
    title: PLAIN_TITLE,
    sentence: CAN_START_SENTENCE,
    controls: ["One more round", "Stop here", "Check outcome"],
  },
  {
    state: "asking are you sure (one more round)",
    capabilities: OPERATE,
    item: stopped,
    act: async (card: Awaited<ReturnType<typeof inbox>>) => {
      await card.press("One more round");
    },
    title: PLAIN_TITLE,
    sentence: CAN_START_SENTENCE,
    controls: ["Ask for one round", "Cancel"],
  },
  {
    state: "asking are you sure (stop here, a round can start)",
    capabilities: OPERATE,
    item: stopped,
    act: async (card: Awaited<ReturnType<typeof inbox>>) => {
      await card.press("Stop here");
    },
    title: PLAIN_TITLE,
    sentence: CAN_START_SENTENCE,
    controls: ["Stop the rounds", "Cancel"],
  },
  {
    state: "asking are you sure (stop here, none can start)",
    capabilities: OPERATE,
    item: { ...stopped, occurrenceId: stopped.inboxId },
    act: async (card: Awaited<ReturnType<typeof inbox>>) => {
      await card.press("Stop here");
    },
    title: PLAIN_TITLE,
    sentence: NONE_CAN_START_SENTENCE,
    controls: ["Stop the rounds", "Cancel"],
  },
])(
  "state table: $state shows a plain title and matching sentence",
  async ({ capabilities, item, act, title, sentence, controls }) => {
    const card = await inbox(capabilities, item, row);
    try {
      await act(card);
      const listTitle =
        card.view.root.querySelector(".inbox-row .record-title")?.textContent ??
        "";
      const heading = card.view.detail.querySelector("h2")?.textContent ?? "";
      const guidance =
        card.view.detail.querySelector(".inbox-guidance")?.textContent ?? "";
      expect(listTitle).toBe(title);
      expect(heading).toBe(title);
      expect(heading).not.toContain("?");
      expect(guidance).toBe(sentence);
      // The guidance sentence never names buttons that disappear on confirmation or pending states.
      expect(guidance).not.toContain("One more round");
      expect(guidance).not.toContain("Stop here");
      expect(buttons(card.view.detail)).toEqual([...controls]);
      expect(card.view.detail.textContent).not.toMatch(/take over/i);
    } finally {
      card.view.dispose();
    }
  },
);

test("an item from an older Hub without newer fields shows a sensible title and card", async () => {
  const { occurrenceId: _occ, ...olderItem } = stopped;
  const { url: _url, reason: _reason, ...olderRow } = row;
  const { view } = await inbox(OPERATE, olderItem, olderRow);
  try {
    expect(view.detail.querySelector("h2")?.textContent).toBe(PLAIN_TITLE);
    expect(view.detail.querySelector(".inbox-guidance")?.textContent).toBe(
      NONE_CAN_START_SENTENCE,
    );
    expect(buttons(view.detail)).toEqual(["Stop here"]);
    expect(view.detail.textContent).not.toMatch(/take over/i);
  } finally {
    view.dispose();
  }

  expect(
    titleOf({
      ...olderItem,
      summary: "Two repair rounds made no progress: PR #7",
    }),
  ).toBe("Repairs stopped on PR #7");
  expect(titleOf({ ...olderItem, summary: "Repair limit reached" })).toBe(
    "Repair limit reached",
  );
  expect(whyOf({ ...olderItem, summary: "Repair limit reached" })).toContain(
    "used all the rounds",
  );
});

test("no text of the app asks to take over a pull request", () => {
  const srcDir = join(import.meta.dirname, "..");
  for (const name of readdirSync(srcDir)) {
    if (!name.endsWith(".ts") && !name.endsWith(".html")) continue;
    const content = readFileSync(join(srcDir, name), "utf8");
    expect(content).not.toMatch(/\btake over\b/i);
  }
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
      const title = titleOf(item);
      expect(title).not.toContain("?");
      expect(`${title} ${whyOf(item)} ${nextOf(item)}`).not.toMatch(
        /take over/i,
      );
    }
  }
});

const HUB_ROUND_SUMMARY_CASES = `
no-progress | Two repair rounds made no progress: PR #7 · Export report | Repairs stopped on “Export report” | Repair handed off
round-limit | Repair limit reached — needs a person: PR #7 · Export report | Repairs stopped on “Export report” | Repair handed off
refused-at-source | Machines find it held or closed, Jig does not — needs a person: PR #7 · Export report | Repairs stopped on “Export report” | Repair handed off
wait-expired: checks | The checks did not finish in time — needs a person: PR #7 · Export report | Repairs stopped on “Export report” | Repair handed off
wait-expired: reviewer | The reviewer did not report in time — needs a person: PR #7 · Export report | Repairs stopped on “Export report” | Repair handed off
wait-expired: evidence with time | Jig could not read enough of it from GitHub since 2026-12-24T19:20:00Z — needs a person: PR #7 · Export report | Jig could not read “Export report” in full | Not fully read from GitHub
wait-expired: evidence without time | Jig did not get enough evidence in time — needs a person: PR #7 · Export report | Jig could not read “Export report” in full | Not fully read from GitHub
wait-expired: evidence without time or title | Jig did not get enough evidence in time — needs a person: PR #7 | Jig could not read PR #7 in full | Not fully read from GitHub
wait-expired: evidence without time or colon | Jig did not get enough evidence in time — needs a person | Jig did not get enough evidence in time — needs a person | Not fully read from GitHub
wait-expired: unrelated-check (single check) | The failed check is outside the pull request's change and did not run again in time (“ci: lint”) — needs a person: PR #7 · Export report | “ci: lint” failed outside the change on “Export report” | Check outside the change
wait-expired: unrelated-check (multiple checks) | The failed check is outside the pull request's change and did not run again in time (“ci: lint”, “docs”) — needs a person: PR #7 · Export report | “ci: lint”, “docs” failed outside the change on “Export report” | Check outside the change
wait-expired: unrelated-check (no check names) | The failed check is outside the pull request's change and did not run again in time — needs a person: PR #7 · Export report | A check failed outside the change on “Export report” | Check outside the change
wait-expired: comparison-refused | A machine refused this head and base as moved, and neither changed in time — needs a person: PR #7 · Export report | Comparison refused on “Export report”: a machine reported a move | Comparison refused
wait-expired: comparison-refused without title | A machine refused this head and base as moved, and neither changed in time — needs a person: PR #7 | Comparison refused on PR #7: a machine reported a move | Comparison refused
unknown future Hub round summary | Something newer: PR #7 · Export report | Repairs stopped on “Export report” | Repair handed off
`
  .trim()
  .split("\n")
  .map((line) => {
    const parts = line.split(" | ");
    if (parts.length !== 4) throw new Error(`bad case row: ${line}`);
    const [name = "", summary = "", title = "", label = ""] = parts;
    return { name, summary, title, label };
  });

test.each(HUB_ROUND_SUMMARY_CASES)(
  "Hub round summary ($name) renders the expected list and card title and label",
  async ({ summary, title, label }) => {
    const item: ViewerInboxItem = { ...stopped, summary };
    expect(titleOf(item)).toBe(title);
    expect(labelOf(item)).toBe(label);
    const { view } = await inbox(OPERATE, item, row);
    try {
      expect(
        view.root.querySelector(".inbox-row .record-title")?.textContent,
      ).toBe(title);
      expect(view.root.querySelector(".inbox-row")?.textContent).toContain(
        label,
      );
      expect(view.detail.querySelector("h2")?.textContent).toBe(title);
      expect(view.detail.querySelector(".eyebrow")?.textContent).toContain(
        label,
      );
    } finally {
      view.dispose();
    }
  },
);

test.each([
  "Jig did not get enough evidence in time — needs a person: #7 · Export report",
  "Jig could not read enough of it from GitHub since 2026-12-24T19:20:00Z — needs a person: #7 · Export report",
])(
  "a non-round item with an evidence summary is not treated as an unread round: %s",
  (summary) => {
    const other: ViewerInboxItem = {
      ...stopped,
      inboxId: "exhausted:issue:github.com:1:7:1",
      summary,
    };
    expect(titleOf(other)).toBe("Try “Export report” again?");
    expect(labelOf(other)).toBe("Attempts spent");
  },
);

const FIVE_CARD_FORMS: readonly (readonly [string, string])[] = [
  [
    "ordinary stopped repair",
    "Two repair rounds made no progress: PR #7 · Export report",
  ],
  [
    "unread with time",
    "Jig could not read enough of it from GitHub since 2026-12-24T19:20:00Z — needs a person: PR #7 · Export report",
  ],
  [
    "unread without time",
    "Jig did not get enough evidence in time — needs a person: PR #7 · Export report",
  ],
  [
    "unrelated check",
    "The failed check is outside the pull request's change and did not run again in time (“ci: lint”) — needs a person: PR #7 · Export report",
  ],
  [
    "refused comparison",
    "A machine refused this head and base as moved, and neither changed in time — needs a person: PR #7 · Export report",
  ],
];

test.each(
  FIVE_CARD_FORMS.flatMap(([form, summary]) => [
    [form, true, summary] as const,
    [form, false, summary] as const,
  ]),
)(
  "stop confirmation question names what Stop the rounds does (%s, further round: %s)",
  async (_form, canStart, summary) => {
    const item: ViewerInboxItem = {
      ...stopped,
      occurrenceId: canStart ? ONE_MORE : stopped.inboxId,
      summary,
    };
    const { view, press } = await inbox(OPERATE, item, row);
    try {
      await press("Stop here");
      const question =
        view.detail.querySelector(".quick-actions p")?.textContent ?? "";
      expect(question).toBe(
        "Stop the rounds? Jig starts no more work on this pull request and does not merge it until a person releases the stop in Work.",
      );
      expect(question).not.toContain("Stop here?");
      expect(buttons(view.detail)).toEqual(["Stop the rounds", "Cancel"]);
      if (canStart) {
        await press("Cancel");
        await press("One more round");
        const retryQuestion =
          view.detail.querySelector(".quick-actions p")?.textContent ?? "";
        expect(retryQuestion).toBe(
          "Ask Jig for exactly one more repair round for this commit? It reads the pull request from GitHub first, and starts no round if nothing needs a repair.",
        );
        expect(buttons(view.detail)).toEqual(["Ask for one round", "Cancel"]);
      }
    } finally {
      view.dispose();
    }
  },
);

test.each([
  [
    "One more round",
    "One more round",
    "Ask for one round",
    "recorded. Jig has not applied it yet.",
    "Retry:",
    "You · Retry",
  ],
  [
    "Stop here",
    "Stop the rounds",
    "Stop the rounds",
    "recorded. It blocks new work.",
    "Stop here",
    "You · Stop here",
  ],
] as const)(
  "%s post-press lifecycle (waiting, timeout, pause, recorded, receipt) names %s",
  async (open, actName, send, recordedPhrase, unwantedStatus, unwantedReceipt) => {
    const card = await inbox(OPERATE, stopped, row);
    try {
      const statusText = () =>
        card.view.detail.querySelector("[role=status]")?.textContent ?? "";
      const firstReply = card.holdReply();
      await card.press(open);
      await card.press(send);
      await until(() => statusText().includes("sending…"));
      expect(statusText()).toBe(`${actName}: sending…`);
      expect(statusText()).not.toContain(unwantedStatus);

      firstReply(new DOMException("timeout", "TimeoutError"));
      await until(() => statusText().includes("Repeat the same request"));
      expect(statusText()).toContain(
        "Jig did not confirm this. Request timed out.",
      );
      expect(statusText()).toContain(
        `${actName}: Jig’s answer did not arrive, so it may or may not be recorded.`,
      );
      expect(statusText()).not.toContain(unwantedStatus);

      const pauseReply = card.holdReply();
      await card.press("Repeat the same request");
      pauseReply(new ViewerError("recovery-paused"));
      await until(() =>
        statusText().includes("takes no changes while it recovers"),
      );
      expect(statusText()).toContain(
        `${actName}: Jig takes no changes while it recovers`,
      );
      expect(statusText()).not.toContain(unwantedStatus);

      const okReply = card.holdReply();
      await card.press("Repeat the same request");
      okReply();
      await until(() => statusText().includes(recordedPhrase));
      expect(statusText()).toContain(`${actName}: ${recordedPhrase}`);
      expect(statusText()).not.toContain(unwantedStatus);

      card.set([], row);
      await until(() =>
        (card.view.detail.textContent ?? "").includes(`You · ${actName}`),
      );
      expect(card.view.detail.textContent).not.toContain(unwantedReceipt);
    } finally {
      card.view.dispose();
    }
  },
);

test.each([
  ["work-stopped", "A hold or stop blocks another round.", "blocks this retry"],
  ["work-stopped", "ask for one more round from Inbox", "retry from Inbox"],
  ["budget-exhausted", "Jig gives no further round now:", "no further attempt"],
] as const)(
  "refused One more round (%s) names another round, not retry/attempt",
  async (code, wanted, unwanted) => {
    const refused = await inbox(OPERATE, stopped, row);
    try {
      const statusText = () =>
        refused.view.detail.querySelector("[role=status]")?.textContent ?? "";
      const answer = refused.holdReply();
      await refused.press("One more round");
      await refused.press("Ask for one round");
      await until(() => refused.sent.length === 1);
      answer(new ViewerRefusal(code));
      await until(
        () => statusText().length > 0 && !statusText().includes("sending…"),
      );
      expect(statusText()).toContain(wanted);
      expect(statusText()).not.toContain(unwanted);
    } finally {
      refused.view.dispose();
    }
  },
);

test("terminal outcomes keep the round button's act name", async () => {
  for (const [open, send, actName] of [
    ["One more round", "Ask for one round", "One more round"],
    ["Stop here", "Stop the rounds", "Stop the rounds"],
  ] as const) {
    for (const [outcome, phrase] of [
      ["applied", "applied."],
      ["rejected", "rejected. Review the latest evidence."],
      ["expired", "expired without taking effect."],
      ["superseded", "replaced by a later change."],
    ] as const) {
      const fixture = await writesFixture();
      Object.defineProperties(fixture.viewer, {
        change: {
          value: async () => ({ requestId: "req-1", state: "recorded" }),
        },
        request: {
          value: async () => ({ state: outcome }),
        },
      });
      const actions = new HubActions(fixture.viewer);
      actions.update(fixture.state, row, {
        verb: "round",
        inboxId: stopped.inboxId,
        oneMore: ONE_MORE,
      });
      const click = (label: string) =>
        [...actions.root.querySelectorAll("button")]
          .find(({ textContent }) => textContent === label)
          ?.click();
      click(open);
      click(send);
      await until(() =>
        (
          actions.root.querySelector("[role=status]")?.textContent ?? ""
        ).includes("Check outcome"),
      );
      click("Check outcome");
      await until(() =>
        (
          actions.root.querySelector("[role=status]")?.textContent ?? ""
        ).includes(phrase),
      );
      expect(actions.root.querySelector("[role=status]")?.textContent).toBe(
        `${actName}: ${phrase}`,
      );
      actions.dispose();
    }
  }
});

test("outdated machines on a non-conflict round do not claim a conflict", () => {
  const why = whyOf({
    ...stopped,
    summary:
      "Every machine needs an update before it can take this — needs a person: PR #7 · Export",
  });
  expect(why).toContain("whoever runs one has to install it");
  expect(why).not.toContain("conflict");
});
