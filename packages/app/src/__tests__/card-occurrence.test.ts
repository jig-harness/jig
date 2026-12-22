// Scope: a press on an Inbox card acts on what the card shows and on nothing
// else. Where the Hub does not say what it shows, a link stands in its place.
import { expect, test } from "bun:test";
import type { MergeControl, ViewerRowUpdate } from "@jig/protocol/contract";
import { HubActions } from "../hub-actions.ts";
import { titleOf } from "../inbox-words.ts";
import { MergeActions } from "../merge-actions.ts";
import { ViewerRefusal } from "../protocol.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW, scope } from "./fixtures.ts";
import {
  held,
  heldRow,
  inbox,
  mergeable,
  publication,
  pull,
  ready,
  refusal,
  row,
} from "./inbox-fixture.ts";
import { writesFixture } from "./personal-fixtures.ts";

useDocument();

const OPERATE = ["work.read", "work.operate"];
const MERGE = ["work.read", "work.merge"];
const bobs = {
  holdId: "request-bob",
  kind: "stop",
  placedBy: "viewer",
  placedAtMs: NOW - 30_000,
} as const;

const labels = (root: HTMLElement) =>
  [...root.querySelectorAll("button")]
    .filter((node) => !node.closest("[hidden]"))
    .map((node) => node.textContent);
const linkOf = (root: HTMLElement, text: string) =>
  [...root.querySelectorAll("a")]
    .find((node) => node.textContent === text)
    ?.getAttribute("href");
const press = (root: HTMLElement, label: string) => {
  const found = [...root.querySelectorAll("button")].find(
    (node) => node.textContent === label && !node.disabled,
  );
  if (!found) throw new Error(`No button ${label}: ${labels(root).join()}`);
  found.click();
};

test("Publish names the card's occurrence, and a replaced attempt gets no button", async () => {
  const { view, press: push, sent, status } = await inbox(OPERATE);
  await push("Publish");
  await until(() => sent.length > 0);
  expect(sent[0]?.[1]).toMatchObject({
    attempt: 1,
    expectedOccurrenceId: publication.occurrenceId,
  });
  view.dispose();

  const other = await inbox([], publication);
  Object.assign(other.status, {
    attempt: 2,
    occurrenceId: "publication:another",
  });
  other.set([publication], row, {
    authority: { ...hello, capabilities: OPERATE } as never,
  });
  await until(() => !!other.view.detail.textContent?.includes("newer result"));
  expect(labels(other.view.detail)).not.toContain("Publish");
  // Another result's commit and patch are not this card's.
  expect(other.view.detail.querySelector(".publication-result")).toBeNull();
  expect(linkOf(other.view.detail, "Look again in Work")).toBe(
    `#work/${encodeURIComponent(row.workId)}`,
  );
  expect(status).toBeDefined();
  other.view.dispose();
});

test("a Hub that does not name the publication gets a link to Work", async () => {
  const { view, set, status } = await inbox([]);
  delete status.occurrenceId;
  set([publication], row, {
    authority: { ...hello, capabilities: OPERATE } as never,
  });
  await until(() => !!linkOf(view.detail, "Review in Work"));
  expect(labels(view.detail)).not.toContain("Publish");
  view.dispose();
});

test("Release on a card names its hold and leaves another person's alone", async () => {
  const {
    view,
    press: push,
    sent,
  } = await inbox(OPERATE, held, {
    ...heldRow,
    blockerKinds: ["hold", "stopped"],
    holds: [bobs, refusal],
  });
  await push("Release");
  expect(view.detail.querySelector(".quick-actions")?.textContent).toContain(
    "the Hub’s hold",
  );
  await push("Release it");
  await until(() => sent.length > 0);
  expect(sent).toEqual([
    ["work.release", expect.objectContaining({ holdId: refusal.holdId })],
  ]);
  view.dispose();
});

test("a card whose hold is gone offers no Release of the one that came since", async () => {
  const { view, set, press: push, sent } = await inbox(OPERATE, held, heldRow);
  await push("Release");
  const confirm = view.detail.querySelector<HTMLButtonElement>(
    ".quick-actions .primary",
  );
  set([held], { ...heldRow, holds: [bobs] });
  confirm?.click();
  expect(sent).toEqual([]);
  expect(labels(view.detail)).not.toContain("Release");
  expect(view.detail.textContent).toContain("no longer in force");
  expect(linkOf(view.detail, "Open in Work")).toBeDefined();
  view.dispose();
});

test("a Hub that does not name holds gets a link to Work", async () => {
  const { holds: _, ...unnamed } = heldRow;
  const { view } = await inbox(OPERATE, held, unnamed);
  expect(labels(view.detail)).not.toContain("Release");
  expect(linkOf(view.detail, "Open in Work")).toBe(
    `#work/${encodeURIComponent(row.workId)}`,
  );
  view.dispose();
});

test("a lost answer is sent again with the same hold and key, once per press", async () => {
  const one = await inbox(OPERATE, held, heldRow);
  const answer = one.holdReply();
  await one.press("Release");
  await one.press("Release it");
  const again = one.view.detail.querySelector<HTMLButtonElement>(
    ".quick-actions .primary",
  );
  again?.click();
  answer(new Error("reply lost"));
  await one.press("Repeat the same request");
  await until(() => one.sent.length > 1);
  expect(one.sent).toHaveLength(2);
  expect(one.sent[1]).toEqual(one.sent[0] as (typeof one.sent)[number]);
  one.view.dispose();
});

async function work(shown: ViewerRowUpdate) {
  const fixture = await writesFixture();
  const sent: [string, Record<string, unknown>][] = [];
  Object.defineProperty(fixture.viewer, "change", {
    value: async (kind: string, payload: Record<string, unknown>) => {
      sent.push([kind, payload]);
      return { ...scope, requestId: "req-1", state: "recorded" };
    },
  });
  const actions = new HubActions(fixture.viewer);
  const state = fixture.set({
    authority: { ...hello, capabilities: OPERATE } as never,
  });
  const show = (next: ViewerRowUpdate) => actions.update(state, next);
  show(shown);
  return { actions, root: actions.root, show, sent };
}

const both: ViewerRowUpdate = {
  ...row,
  state: "blocked",
  blockerKinds: ["hold", "stopped"],
  holds: [refusal, bobs],
};

test("Work releases one hold at a time and keeps a question to its hold", async () => {
  const { root, show, sent } = await work(both);
  const quick = root.querySelector<HTMLElement>(".quick-actions");
  if (!quick) throw new Error("No quick actions");
  const shown = labels(quick);
  expect(shown).toHaveLength(2);
  expect(shown[0]).toStartWith("Release the Hub’s hold");
  expect(shown[1]).toStartWith("Release a person’s stop");
  press(quick, shown[1] ?? "");
  const confirm = quick.querySelector<HTMLButtonElement>(".primary");
  // Another person released it meanwhile.
  show({ ...both, blockerKinds: ["hold"], holds: [refusal] });
  confirm?.click();
  expect(sent).toEqual([]);
  press(quick, "Release");
  press(quick, "Release it");
  await until(() => sent.length > 0);
  expect(sent[0]?.[1]).toMatchObject({ holdId: refusal.holdId });

  // Released, while a hold placed since then stays.
  await until(() => !!root.textContent?.includes("Release: recorded"));
  show({ ...both, blockerKinds: ["stopped"], holds: [bobs] });
  expect(root.textContent).not.toContain("Release: recorded");
});

test("the form in Work asks which hold, and never falls back to another", async () => {
  const { root, show, sent } = await work(both);
  const [verb, , which] = root.querySelectorAll("select");
  const form = root.querySelector("form");
  if (!verb || !which || !form) throw new Error("No form");
  verb.value = "release";
  verb.dispatchEvent(new Event("change"));
  const submit = () =>
    form.dispatchEvent(new Event("submit", { cancelable: true }));
  submit();
  expect(sent).toEqual([]);
  which.value = bobs.holdId;
  show({ ...both, holds: [refusal] });
  expect(which.value).toBe("");
  submit();
  expect(sent).toEqual([]);
  which.value = refusal.holdId;
  submit();
  await until(() => sent.length > 0);
  expect(sent[0]?.[1]).toMatchObject({ holdId: refusal.holdId });
});

test("Work offers no Release where only a label holds, and an older Hub's as before", async () => {
  const label = await work({ ...both, blockerKinds: ["hold"], holds: [] });
  expect(
    labels(label.root.querySelector(".quick-actions") as HTMLElement),
  ).toEqual([]);

  const { holds: _, ...unnamed } = both;
  const older = await work(unnamed);
  press(older.root, "Release");
  press(older.root, "Release it");
  await until(() => older.sent.length > 0);
  expect(older.sent[0]?.[1]).not.toHaveProperty("holdId");
});

/** Runs `body` with a storage of its own for the request that is kept. */
async function withStorage(body: () => Promise<void>): Promise<void> {
  const kept = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
    },
  });
  try {
    await body();
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
}

test("Merge names the card's occurrence in its wish", () =>
  withStorage(async () => {
    const {
      view,
      press: push,
      sent,
    } = await inbox(MERGE, ready, pull, [mergeable()]);
    await push("Merge");
    view.detail
      .querySelector<HTMLButtonElement>("[data-confirm-merge]")
      ?.click();
    await until(() => sent.length > 0);
    expect(sent[0]).toEqual([
      "merge.wish",
      expect.objectContaining({
        expectedOccurrenceId: ready.occurrenceId,
        expectedHeadSha: "a".repeat(40),
      }),
    ]);
    view.dispose();
  }));

test("a card does not merge a newer commit, and says so", () =>
  withStorage(async () => {
    const newer = mergeable({
      headSha: "c".repeat(40),
      occurrenceId: "merge-ready:newer",
    });
    const stale = await inbox(MERGE, ready, pull, [newer]);
    await until(
      () => !!stale.view.detail.textContent?.includes("newer commit"),
    );
    expect(labels(stale.view.detail)).not.toContain("Merge");
    expect(linkOf(stale.view.detail, "Look again in Merge")).toBe(
      `#merge/${encodeURIComponent(pull.workId)}`,
    );
    stale.view.dispose();

    // The commit moves between the question and its answer.
    const moving = await inbox(MERGE, ready, pull, [mergeable()]);
    await moving.press("Merge");
    moving.merges.splice(0, 1, newer);
    const reads = moving.asked.length;
    moving.view.detail
      .querySelector<HTMLButtonElement>("[data-confirm-merge]")
      ?.click();
    await until(() => moving.asked.length > reads);
    await until(
      () =>
        !!moving.view.detail.querySelector("[data-confirmation-notice]")
          ?.textContent,
    );
    expect(moving.sent).toEqual([]);
    moving.view.dispose();
  }));

test("a Hub that does not name the pull request's item gets a link to Merge", () =>
  withStorage(async () => {
    const { occurrenceId: _, ...unnamed } = mergeable();
    const { view } = await inbox(MERGE, ready, pull, [unnamed]);
    await until(() => !!linkOf(view.detail, "Open in Merge"));
    expect(labels(view.detail)).not.toContain("Merge");
    view.dispose();
  }));

test("an earlier commit's answered request leaves no receipt on the new card", () =>
  withStorage(async () => {
    const first = await inbox(MERGE, ready, pull, [mergeable()]);
    const answer = first.holdReply();
    await first.press("Merge");
    first.view.detail
      .querySelector<HTMLButtonElement>("[data-confirm-merge]")
      ?.click();
    await until(() => first.sent.length > 0);
    first.view.dispose();
    answer(new Error("page closed"));

    const next = {
      ...ready,
      inboxId: "merge-ready:newer",
      occurrenceId: "merge-ready:newer",
    };
    const second = await inbox(MERGE, next, pull, [
      mergeable({
        headSha: "c".repeat(40),
        occurrenceId: next.occurrenceId,
      }),
    ]);
    await second.press("Check request");
    await until(() => second.sent.length > 0);
    expect(second.sent[0]).toEqual(
      first.sent[0] as (typeof first.sent)[number],
    );
    await second.press("Merge");
    expect(second.view.root.textContent).toContain("Needs your action · 1");
    second.set([]);
    expect(second.view.root.textContent).toContain("Recent outcomes · 0");
    second.view.dispose();
  }));

test("Merge lifts each hold by its name", async () => {
  const fixture = await writesFixture();
  const sent: unknown[] = [];
  const control = {
    ...mergeable(),
    button: undefined,
    unavailable: "held",
    releases: [
      { workId: pull.workId, evidenceRevision: 1, holds: [refusal, bobs] },
    ],
  } as unknown as MergeControl;
  Object.defineProperties(fixture.viewer, {
    merge: { value: async () => ({ items: [control], truncated: false }) },
    change: {
      value: async (kind: string, payload: unknown) => {
        sent.push([kind, payload]);
        return { requestId: "req-1", state: "recorded" };
      },
    },
  });
  const actions = new MergeActions(fixture.viewer);
  actions.update(
    fixture.set({
      authority: {
        ...hello,
        capabilities: ["work.operate", "work.merge"],
      } as never,
    }),
    { workId: pull.workId, repoId: pull.repoId, prNumber: 7 },
  );
  await until(() => labels(actions.root).length === 2);
  const lift = labels(actions.root).find((text) =>
    text?.startsWith("Lift a person’s stop"),
  );
  press(actions.root, lift ?? "");
  await until(() => sent.length > 0);
  expect(sent).toEqual([
    ["work.release", expect.objectContaining({ holdId: bobs.holdId })],
  ]);
  actions.dispose();
});

test("a refused publication of a pull request keeps its number and title", () => {
  const of = (name: string) =>
    titleOf({
      ...held,
      summary: `Publication refused — The branch (main) moved. (${name})`,
    });
  expect(of("PR #7 · Export report")).toBe("Release “Export report”?");
  expect(of("PR #7")).toBe("Release PR #7?");
  expect(of("#22")).toBe("Release #22?");
});

test("a refusal says that the hold or the commit is not the one shown", async () => {
  const one = await inbox(OPERATE, held, heldRow);
  const answer = one.holdReply();
  await one.press("Release");
  await one.press("Release it");
  answer(new ViewerRefusal("stale-revision"));
  await until(() => !!one.view.detail.textContent?.includes("changed since"));
  expect(one.view.detail.textContent).not.toContain("Repeat the same request");
  one.view.dispose();
});
