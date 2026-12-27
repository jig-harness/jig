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
import { withStorage } from "./storage.ts";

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
    "Jig’s hold",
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
  expect(shown[0]).toStartWith("Release Jig’s hold");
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

test("the form in Work names the attempt it shows and asks again about another", async () => {
  const { root, show, sent } = await work({ ...row, attempt: 1 });
  const [verb, scopes] = root.querySelectorAll("select");
  const form = root.querySelector("form");
  const reason = form?.querySelector("input");
  if (!verb || !scopes || !form || !reason) throw new Error("No form");
  const submit = () =>
    form.dispatchEvent(new Event("submit", { cancelable: true }));
  const choose = (action: string, scope?: string) => {
    verb.value = action;
    verb.dispatchEvent(new Event("change"));
    if (scope) scopes.value = scope;
  };
  choose("stop", "attempt");
  reason.value = "Wrong branch";
  expect(scopes.selectedOptions[0]?.textContent).toBe("Attempt 1");
  show({ ...row, attempt: 2 });
  submit();
  choose("retry");
  expect(form.textContent).toContain("The newest attempt is 2.");
  show({ ...row, attempt: 3 });
  submit();
  expect(sent).toEqual([]);
  expect(form.textContent).toContain("Another attempt has started");

  choose("retry");
  submit();
  await until(() => sent.length > 0);
  expect(sent[0]).toEqual([
    "work.retry",
    expect.objectContaining({ attempt: 3 }),
  ]);
});

test("a stop of the whole drive is about the work, whichever attempt runs", async () => {
  const { root, show, sent } = await work({ ...row, attempt: 1 });
  const [verb] = root.querySelectorAll("select");
  const reason = root.querySelector<HTMLInputElement>("form input");
  if (!verb || !reason) throw new Error("No form");
  verb.value = "stop";
  verb.dispatchEvent(new Event("change"));
  reason.value = "Not now";
  show({ ...row, attempt: 2 });
  root
    .querySelector("form")
    ?.dispatchEvent(new Event("submit", { cancelable: true }));
  await until(() => sent.length > 0);
  expect(sent[0]?.[1]).toEqual({
    scope: "drive",
    workId: row.workId,
    idempotencyKey: expect.any(String),
    reason: "Not now",
  });
});

test("Work offers no Release where only a label holds, nor where a Hub names no hold", async () => {
  const label = await work({ ...both, blockerKinds: ["hold"], holds: [] });
  expect(
    labels(label.root.querySelector(".quick-actions") as HTMLElement),
  ).toEqual([]);

  const { holds: _, ...unnamed } = both;
  const older = await work(unnamed);
  const quick = older.root.querySelector<HTMLElement>(".quick-actions");
  expect(quick?.hidden).toBe(false);
  expect(labels(quick as HTMLElement)).toEqual([]);
  expect(quick?.textContent).toContain(
    "Ask whoever runs the hub to update it first",
  );
  const verb = older.root.querySelector("select");
  if (!verb) throw new Error("No form");
  verb.value = "release";
  verb.dispatchEvent(new Event("change"));
  older.root
    .querySelector("form")
    ?.dispatchEvent(new Event("submit", { cancelable: true }));
  expect(older.sent).toEqual([]);
});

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
      () => !!stale.view.detail.textContent?.includes("newer commit or"),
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

test("a confirmation does not carry over to newer evidence on the same commit", () =>
  withStorage(async () => {
    const newer = mergeable({
      evidenceRevision: 2,
      occurrenceId: "merge-ready:rechecked",
    });
    const card = await inbox(MERGE, ready, pull, [mergeable()]);
    await card.press("Merge");
    card.merges.splice(0, 1, newer);
    card.view.detail
      .querySelector<HTMLButtonElement>("[data-confirm-merge]")
      ?.click();
    await until(
      () =>
        !!card.view.detail.querySelector("[data-confirmation-notice]")
          ?.textContent,
    );
    expect(card.sent).toEqual([]);
    // The card draws itself again, and a new press is about what it shows now.
    const { occurrenceId } = newer as { occurrenceId: string };
    card.set([{ ...ready, occurrenceId }], pull);
    await card.press("Merge");
    card.view.detail
      .querySelector<HTMLButtonElement>("[data-confirm-merge]")
      ?.click();
    await until(() => card.sent.length > 0);
    expect(card.sent[0]?.[1]).toMatchObject({
      expectedOccurrenceId: occurrenceId,
      expectedEvidenceRevision: 2,
    });
    card.view.dispose();
  }));

test("Merge asks again when the evidence of the same commit changed", () =>
  withStorage(async () => {
    const fixture = await writesFixture();
    const sent: unknown[] = [];
    let control = mergeable();
    let reads = 0;
    Object.defineProperties(fixture.viewer, {
      merge: {
        value: async () => {
          reads += 1;
          return { items: [control], truncated: false };
        },
      },
      change: {
        value: async (kind: string) => {
          sent.push(kind);
          return { requestId: "req-1", state: "recorded" };
        },
      },
    });
    const actions = new MergeActions(fixture.viewer);
    actions.update(
      fixture.set({ authority: { ...hello, capabilities: MERGE } as never }),
      { workId: pull.workId, repoId: pull.repoId, prNumber: 7 },
    );
    await until(() => labels(actions.root).includes("Merge"));
    press(actions.root, "Merge");
    control = mergeable({
      evidenceRevision: 2,
      occurrenceId: "merge-ready:rechecked",
    });
    const before = reads;
    press(actions.dialog, "Merge");
    await until(() => reads > before);
    await until(
      () =>
        !!actions.dialog.querySelector("[data-confirmation-notice]")
          ?.textContent || sent.length > 0,
    );
    expect(sent).toEqual([]);
    actions.dispose();
  }));

test("a merge that the Hub refused as stale is not sent again by itself", () =>
  withStorage(async () => {
    const one = await inbox(MERGE, ready, pull, [mergeable()]);
    const answer = one.holdReply();
    await one.press("Merge");
    one.view.detail
      .querySelector<HTMLButtonElement>("[data-confirm-merge]")
      ?.click();
    await until(() => one.sent.length > 0);
    answer(new ViewerRefusal("stale-revision"));
    await until(() =>
      labels(one.view.detail.querySelector(".merge-standing") as HTMLElement)
        .join()
        .includes("Merge"),
    );
    expect(one.sent).toHaveLength(1);
    one.view.dispose();
  }));

test("a revised result under the same item is shown before it can be published", async () => {
  const { view, set, press: push, sent, status, revise } = await inbox(OPERATE);
  await until(() => labels(view.detail).includes("Publish"));
  const old = [...view.detail.querySelectorAll("button")].find(
    ({ textContent }) => textContent === "Publish",
  );
  revise({ title: "Export report, revised" });
  status.occurrenceId = "publication:revised";
  set([{ ...publication, occurrenceId: "publication:revised" }]);
  old?.click();
  expect(sent).toEqual([]);
  await until(() => !!view.detail.textContent?.includes("report, revised"));
  await push("Publish");
  await until(() => sent.length > 0);
  expect(sent[0]?.[1]).toMatchObject({
    expectedOccurrenceId: "publication:revised",
  });
  view.dispose();
});

test("a press leaves no receipt on what took its item's place", async () => {
  const { view, set, press: push } = await inbox(OPERATE);
  await push("Publish");
  await until(() => !!view.detail.textContent?.includes("Publish recorded"));
  set([{ ...publication, occurrenceId: "publication:revised" }]);
  // Someone else settles the revised one.
  set([]);
  expect(view.root.textContent).toContain("Recent outcomes · 0");
  view.dispose();
});

test("the person's own decision is not called a newer result", async () => {
  const { view, press: push, status } = await inbox(OPERATE);
  const decision = {
    state: "approved",
    actor: "alice",
    recordedAtMs: NOW,
  } as const;
  await push("Publish");
  Object.assign(status, {
    occurrenceId: "publication:decided",
    canApprove: false,
    decision,
  });
  await until(() => !!view.detail.textContent?.includes("requested by alice"));
  expect(view.detail.textContent).not.toContain("newer result");
  expect(labels(view.detail)).not.toContain("Publish");
  view.dispose();
});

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

test("Ask again waits for recovery of an unanswered merge request", () =>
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

    const fixture = await writesFixture();
    const asks: string[] = [];
    Object.defineProperties(fixture.viewer, {
      merge: {
        value: async (id: string, _signal: AbortSignal, again?: boolean) => {
          if (again) asks.push(id);
          return { items: [mergeable({ button: "none" })], truncated: false };
        },
      },
      change: {
        value: async () => ({ requestId: "req-1", state: "recorded" }),
      },
    });
    const actions = new MergeActions(fixture.viewer);
    actions.update(
      fixture.set({ authority: { ...hello, capabilities: MERGE } as never }),
      {
        workId: pull.workId,
        repoId: pull.repoId,
        prNumber: 7,
        unanswered: "The forge gave no answer. Last asked at 12:00 UTC.",
      },
    );
    expect(labels(actions.root)).toContain("Check request");
    expect(labels(actions.root)).not.toContain("Ask again");
    press(actions.root, "Check request");
    await until(() => labels(actions.root).includes("Ask again"));
    press(actions.root, "Ask again");
    await until(() => asks.length > 0);
    expect(asks).toEqual([pull.workId]);
    actions.dispose();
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
        capabilities: ["work.read", "work.operate", "work.merge"],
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

  // An older Hub says that something holds it, not what.
  Object.assign(control, {
    releases: [{ workId: pull.workId, evidenceRevision: 1 }],
  });
  const older = new MergeActions(fixture.viewer);
  older.update(fixture.state, {
    workId: pull.workId,
    repoId: pull.repoId,
    prNumber: 7,
  });
  await until(
    () =>
      !!older.root.textContent?.includes(
        "Ask whoever runs the hub to update it first",
      ),
  );
  expect(labels(older.root)).toEqual([]);
  older.dispose();
});

test.each([
  [OPERATE, [], "not-permitted", false],
  [OPERATE, [pull.repoId], "not-permitted", true],
  [MERGE, [], "not-permitted", false],
  [MERGE, [], "held", true],
] as const)(
  "Cancel merge follows the rights for the pull's repository (%#)",
  async (capabilities, operates, unavailable, mayCancel) => {
    const fixture = await writesFixture();
    const control = mergeable({
      button: "none",
      whenReady: "unavailable",
      unavailable,
      wish: {
        requestId: "request-1",
        askedBy: "octo",
        endsAtMs: NOW + 60_000,
        stage: "waiting",
        mode: "merge",
        headSha: "a".repeat(40),
        askedAtMs: NOW,
      },
    });
    Object.defineProperty(fixture.viewer, "merge", {
      value: async () => ({ items: [control], truncated: false }),
    });
    const merge = new MergeActions(fixture.viewer);
    try {
      merge.update(
        fixture.set({
          authority: {
            ...hello,
            capabilities: [...capabilities],
            repositories: [pull.repoId, "example/other"],
            operateRepositories: [...operates, "example/other"],
          } as never,
        }),
        { workId: pull.workId, repoId: pull.repoId, prNumber: 7 },
      );
      if (!merge.root.hidden)
        await until(
          () => !!merge.root.querySelector('[data-merge-status="answered"]'),
        );
      expect(labels(merge.root).includes("Cancel merge")).toBe(mayCancel);
    } finally {
      merge.dispose();
    }
  },
);

test("who may act and not read is offered no retry, hold, release or stop", async () => {
  const VERBS = /^(Retry|Hold|Release|Stop|Lift|One more round)/;
  const offered = (root: HTMLElement) =>
    root.closest("[hidden]")
      ? []
      : labels(root).filter((text) => VERBS.test(text ?? ""));
  const control = {
    ...mergeable(),
    button: undefined,
    unavailable: "held",
    releases: [{ workId: pull.workId, evidenceRevision: 1, holds: [bobs] }],
  } as unknown as MergeControl;
  const may = async (capabilities: readonly string[], rights = {}) => {
    const authority = { ...hello, capabilities, ...rights } as never;
    const card = await inbox([...capabilities], held, heldRow);
    card.set([held], heldRow, { authority });
    const fixture = await writesFixture();
    const state = fixture.set({ authority });
    const work = new HubActions(fixture.viewer);
    work.update(state, heldRow);
    let asks = 0;
    Object.defineProperties(fixture.viewer, {
      merge: {
        value: async () => {
          asks += 1;
          return { items: [control], truncated: false };
        },
      },
    });
    const merge = new MergeActions(fixture.viewer);
    merge.update(state, {
      workId: pull.workId,
      repoId: pull.repoId,
      prNumber: 7,
    });
    await until(
      () => asks > 0 && !!merge.root.textContent?.includes("On hold"),
    );
    const seen = [card.view.detail, work.root, merge.root].map(
      (root) => offered(root).length > 0,
    );
    card.view.dispose();
    merge.dispose();
    return seen;
  };
  expect(await may(["work.operate", "work.merge"])).toEqual([
    false,
    false,
    false,
  ]);
  const all = [...OPERATE, "work.merge"];
  expect(await may(all)).toEqual([true, true, true]);
  // Reads this repository and acts only in another, or in this one too.
  const elsewhere = { repositories: [pull.repoId], operateRepositories: [] };
  expect(await may(all, elsewhere)).toEqual([false, false, false]);
  const here = { ...elsewhere, operateRepositories: [pull.repoId] };
  expect(await may(all, here)).toEqual([true, true, true]);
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

const spent = {
  ...held,
  inboxId: "exhausted:x",
  occurrenceId: "exhausted:x",
  summary: "No attempts remain: #22 · Export report",
};
test.each([
  [
    "Retry",
    spent,
    "work-stopped",
    "In Work, use Release a hold or stop, or release a related or wider control at its source (or ask whoever runs the hub). If a label holds the issue, remove it in the tracker, or ask the repository administrator to fix an invalid hold-label policy. Only a person can release a stop. Then choose Evaluate again or retry from Inbox.",
  ],
  ["Retry", spent, "budget-exhausted", "Look at it again in Work"],
  ["Retry", spent, "hub-busy", "Press again in a moment"],
  ["Retry", spent, "stale-revision", "changed since"],
  ["Publish", publication, "work-stopped", "Release it in Work"],
] as const)(
  "%s refused on its card says what to do (%#)",
  async (label, item, code, words) => {
    const one = await inbox(OPERATE, item);
    const answer = one.holdReply();
    await one.press(label);
    if (label === "Retry") await one.press("Retry it");
    await until(() => one.sent.length === 1);
    answer(new ViewerRefusal(code));
    await until(() => !!one.view.detail.textContent?.includes(words));
    expect(one.view.detail.textContent).not.toContain(code);
    one.view.dispose();
  },
);

test("the form in Work does not blame the Hub where nothing holds the work", async () => {
  const { state, viewer } = await writesFixture();
  const actions = new HubActions(viewer);
  const [verb] = actions.root.querySelectorAll("select");
  if (!verb) throw new Error("No form");
  actions.update(state, row);
  verb.value = "release";
  verb.dispatchEvent(new window.Event("change") as unknown as Event);
  expect(actions.root.textContent).toContain(
    "No hold or stop is in force on this work.",
  );
  actions.update(state, { ...row, blockerKinds: ["hold"] });
  expect(actions.root.textContent).toContain(
    "Ask whoever runs the hub to update it first",
  );
});
