// Scope: the card of a write whose outcome nobody saw: what was sent, what
// GitHub shows now, and the two answers, each bound to what the card showed.
import { expect, test } from "bun:test";
import type { ViewerInboxItem } from "@jig/protocol/contract";
import type { WriteCheck } from "@jig/protocol/write-check";
import { InboxView } from "../inbox-view.ts";
import type { LiveViewer } from "../live-viewer.ts";
import { ViewerError, ViewerRefusal } from "../protocol.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW } from "./fixtures.ts";
import { REPO, writesFixture } from "./personal-fixtures.ts";

useDocument();

const item: ViewerInboxItem = {
  inboxId: `effect:${"a".repeat(32)}`,
  workId: "pull:github.com:1001:7",
  repoId: REPO,
  category: "escalated-effect",
  summary: "Review reply outcome unknown for PR #7 · Export report",
  createdAtMs: NOW - 3_600_000,
};
const evidence = `sha256:${"b".repeat(64)}`;
const waiting: WriteCheck = {
  state: "waiting",
  sent: ["A reply to a review thread on pull request #7 of example/app"],
  sentAtMs: NOW - 3_600_000,
  shown: {
    lines: ["octo wrote at 2026-01-02T00:00:05Z: Done \u202e now"],
    url: "https://github.com/example/app/pull/7#discussion_r1",
  },
  evidence,
  answers: ["arrived", "did-not-arrive"],
  absentFromMs: null,
  machineRevoked: false,
  grantRevision: 1,
  grantExpiresAtMs: NOW + 1,
  serverTimeMs: NOW,
};

async function card(
  over: Partial<WriteCheck> | Error = {},
  capabilities = ["work.read", "work.operate"],
) {
  const fixture = await writesFixture();
  let check = over;
  let refusal: Error | undefined;
  const sent: [string, unknown][] = [];
  const viewer = {
    get state() {
      return fixture.state;
    },
    change: async (kind: string, payload: unknown) => {
      sent.push([kind, payload]);
      if (kind === "write.settle") {
        if (refusal) throw refusal;
        return {};
      }
      if (check instanceof Error) throw check;
      return { ...waiting, ...check };
    },
  } as unknown as LiveViewer;
  const list = (items: readonly ViewerInboxItem[]) => {
    const { view } = fixture.state;
    if (!view) throw new Error("No view");
    fixture.set({
      authority: { ...hello, principalKind: "human", capabilities } as never,
      view: { ...view, inbox: new Map(items.map((one) => [one.inboxId, one])) },
    });
  };
  list([item]);
  const view = new InboxView(fixture.state, fixture.writes, viewer);
  const show = () => view.update(fixture.state, item.inboxId, false);
  show();
  const text = () => view.detail.textContent ?? "";
  const button = (label: string) =>
    [...view.detail.querySelectorAll("button")].find(
      ({ textContent }) => textContent === label,
    );
  return {
    view,
    sent,
    text,
    button,
    refuse: (error: Error, next: Partial<WriteCheck> = {}) => {
      refusal = error;
      check = next;
    },
    leave: () => {
      list([]);
      show();
    },
    settled: () => sent.filter(([kind]) => kind === "write.settle"),
    ready: () =>
      until(() => sent.length > 0 && !text().includes("Looking at the")),
  };
}

test("the card shows the text that was sent as the characters it is", async () => {
  const { view, ready, text } = await card({
    text: {
      title: "Fix <b>it</b>",
      text: "One\n**two** \u202e now",
      cut: true,
    },
  });
  await ready();
  const quote = view.detail.querySelector("blockquote");
  expect(quote?.textContent).toBe("One\n**two** ‹U+202E› now");
  expect(quote?.children).toHaveLength(0);
  expect(text()).toContain("Fix <b>it</b>");
  expect(text()).toContain("only the beginning");
  expect(text()).not.toContain("does not know the text");
  view.dispose();
});

test("the card says that a text is not known, and only of a write that has one", async () => {
  for (const [more, unknown] of [
    [{ text: null }, true],
    [{}, false],
  ] as const) {
    const { view, ready, text } = await card(more);
    await ready();
    expect(text().includes("Jig does not know the text")).toBe(unknown);
    view.dispose();
  }
});

test("the card does not say a text is unknown when the write never began", async () => {
  const { view, ready, text } = await card({ sentAtMs: null, text: null });
  await ready();
  expect(text()).toContain("Jig never let the machine begin it.");
  expect(text()).not.toContain("Jig does not know the text");
  view.dispose();
});

test("the card shows what was sent and what GitHub shows, and records that it arrived", async () => {
  const { view, ready, text, button, settled, leave } = await card();
  await ready();
  expect(text()).toContain("Did the review reply for “Export report” arrive?");
  expect(text()).toContain("A reply to a review thread on pull request #7");
  expect(text()).toContain("octo wrote at");
  // What somebody wrote on GitHub cannot turn the card's own words around.
  expect(text()).not.toContain("\u202e");
  const link = [...view.detail.querySelectorAll("a")].find(
    ({ textContent }) => textContent === "Open it on GitHub",
  );
  expect(link?.getAttribute("href")).toBe(waiting.shown?.url ?? "");
  expect(text()).not.toContain("resolve-effect");
  button("It arrived")?.click();
  await until(() => text().includes("Recorded: It arrived."));
  expect(settled()).toEqual([
    ["write.settle", { inboxId: item.inboxId, evidence, answer: "arrived" }],
  ]);
  leave();
  expect(text()).toContain("You · It arrived");
  view.dispose();
});

test("that it did not arrive takes a second press, which says what it confirms", async () => {
  const { view, ready, text, button, settled } = await card({
    answers: ["did-not-arrive"],
    machineRevoked: true,
  });
  await ready();
  expect(button("It arrived")?.disabled).toBe(true);
  expect(text()).toContain("not possible while GitHub does not show it");
  button("It did not arrive")?.click();
  expect(settled()).toEqual([]);
  expect(text()).toContain("Make sure that it is off");
  button("Back")?.click();
  button("It did not arrive")?.click();
  button("Yes, it did not arrive")?.click();
  await until(() => settled().length > 0);
  expect(settled()[0]?.[1]).toMatchObject({
    answer: "did-not-arrive",
    evidence,
  });
  view.dispose();
});

test("an answer to an old view records nothing, and the card shows the new one", async () => {
  const { view, ready, text, button, refuse, settled } = await card();
  await ready();
  const lines = ["The branch moved."];
  refuse(new ViewerRefusal("stale-revision"), {
    shown: { lines, url: null },
    evidence: `sha256:${"c".repeat(64)}`,
  });
  button("It arrived")?.click();
  await until(() => text().includes("The branch moved."));
  expect(text()).toContain("Nothing was recorded");
  // An answer that was lost may count, so the card does not deny it.
  refuse(new ViewerError("deadline-passed"));
  button("It arrived")?.click();
  await until(() => text().includes("It may have been recorded"));
  expect(settled()).toHaveLength(2);
  view.dispose();
});

test("a write that is too young, unread or already settled takes no answer", async () => {
  const young = await card({ answers: [], absentFromMs: NOW + 60_000 });
  await young.ready();
  expect(young.text()).toContain("may still be on its way");
  expect(young.button("It did not arrive")?.disabled).toBe(true);
  young.view.dispose();

  const nothing = { shown: null, evidence: null, answers: [] };
  const unread = await card(nothing);
  await unread.ready();
  expect(unread.text()).toContain("Jig could not read GitHub now");
  expect(unread.button("It arrived")).toBeUndefined();
  expect(unread.button("Look again")).toBeDefined();
  unread.view.dispose();

  const elsewhere = await card({ ...nothing, sent: [] });
  await elsewhere.ready();
  expect(elsewhere.text()).toContain("resolve-effect");
  elsewhere.view.dispose();

  const settled = await card({ ...nothing, state: "settled" });
  await settled.ready();
  expect(settled.text()).toContain("This write is settled");
  expect(settled.button("It arrived")).toBeUndefined();
  settled.view.dispose();
});

test("an older hub, and a viewer without the right, get no answers to press", async () => {
  const older = await card(new ViewerRefusal("not-found"));
  await older.ready();
  expect(older.text()).toContain("resolve-effect");
  expect(older.button("It arrived")).toBeUndefined();
  older.view.dispose();

  const reader = await card({}, ["work.read"]);
  await Bun.sleep(200);
  expect(reader.sent).toEqual([]);
  expect(reader.button("It arrived")).toBeUndefined();
  reader.view.dispose();
});
