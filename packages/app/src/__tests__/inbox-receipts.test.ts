import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import type {
  MergeControl,
  ViewerInboxItem,
  ViewerRowUpdate,
} from "@jig/protocol/contract";
import { publicationPreviewBytes } from "@jig/protocol/publication-preview";
import { InboxView } from "../inbox-view.ts";
import type { LiveState, LiveViewer } from "../live-viewer.ts";
import { until, useDocument } from "./dom.ts";
import { hello, NOW } from "./fixtures.ts";
import { REPO, writesFixture } from "./personal-fixtures.ts";

useDocument();

const WORK = "issue:github.com:1001:22";
const publication: ViewerInboxItem = {
  inboxId: "publication:0123456789abcdef01234567",
  workId: WORK,
  repoId: REPO,
  category: "review-ready",
  summary: "Draft pull request waits for approval: #22 · Export report",
  createdAtMs: NOW - 60_000,
};
const row: ViewerRowUpdate = {
  workId: WORK,
  repoId: REPO,
  issueKey: "22",
  title: "Export report",
  state: "waiting",
  evidenceRevision: 1,
  updatedAtMs: NOW,
  reason: "The result waits for approval.",
};
const content = {
  commit: "a".repeat(40),
  title: "Export report",
  body: "",
  files: ["src/export.ts"],
  protectedFiles: [],
  diff: "+export",
};
const digest = `sha256:${createHash("sha256").update(publicationPreviewBytes(content)).digest("hex")}`;

async function inbox(
  capabilities: readonly string[],
  item: ViewerInboxItem = publication,
  shown: ViewerRowUpdate = row,
  merges: readonly MergeControl[] = [],
) {
  const fixture = await writesFixture();
  const asked: string[] = [];
  let reply: Promise<unknown> | undefined;
  const viewer = {
    get state() {
      return fixture.state;
    },
    publication: async () => ({
      preview: { ...content, digest },
      attempt: 1,
      canApprove: true,
      canWithdraw: false,
    }),
    change: async (kind: string) => {
      asked.push(kind);
      await reply;
      return { requestId: "req-1", state: "recorded" };
    },
    merge: async (workId: string) => {
      asked.push(`merge.show ${workId}`);
      return { items: merges, truncated: false };
    },
  } as unknown as LiveViewer;
  const view = new InboxView(fixture.state, fixture.writes, viewer);
  const set = (
    items: readonly ViewerInboxItem[],
    current: ViewerRowUpdate = shown,
    over: Partial<LiveState> = {},
    selected?: string,
  ) => {
    const { view: seen } = fixture.state;
    if (!seen) throw new Error("No view");
    fixture.set({
      phase: "live",
      authority: { ...hello, capabilities: [...capabilities] } as never,
      view: {
        ...seen,
        rows: new Map([[current.workId, current]]),
        inbox: new Map(items.map((one) => [one.inboxId, one])),
      },
      ...over,
    });
    view.update(fixture.state, selected, true);
  };
  set([item]);
  const press = async (label: string) => {
    const find = () =>
      [...view.detail.querySelectorAll("button")].find(
        ({ textContent, disabled }) => textContent === label && !disabled,
      );
    await until(() => find() !== undefined);
    find()?.click();
  };
  /** The Hub's next reply waits until the answer of this is called. */
  const holdReply = (): ((fault?: Error) => void) => {
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    reply = promise;
    return (fault) => (fault ? reject(fault) : resolve());
  };
  return { view, set, press, asked, holdReply };
}

test("a pressed Publish leaves a receipt with what the Hub reports now", async () => {
  const { view, set, press, asked } = await inbox([
    "work.read",
    "work.operate",
  ]);
  expect(view.detail.textContent).toContain(
    "After you press Publish, the host that prepared it pushes this commit and opens a draft pull request.",
  );
  await press("Publish");
  await until(() => view.detail.textContent?.includes("Publish recorded"));
  expect(asked).toEqual(["work.publication.decide"]);
  // Still listed, so it still waits.
  expect(view.root.textContent).toContain("Needs your action · 1");

  set([], { ...row, reason: "Attempt 1 opened draft pull request #41." });
  expect(view.root.textContent).toContain("Recent outcomes · 1");
  expect(view.root.querySelector(".inbox-stage")?.textContent).toBe("Recorded");
  expect(view.detail.textContent).toContain("Decision receipt");
  expect(view.detail.textContent).toContain("You · Publish");
  expect(view.detail.textContent).not.toContain("Waiting since");
  expect(view.detail.textContent).toContain(
    "Attempt 1 opened draft pull request #41.",
  );
  expect(view.detail.querySelector("button")).toBeNull();

  // A receipt follows the work.
  set([], { ...row, reason: "Pull request #41 is merged." });
  expect(view.detail.textContent).toContain("Pull request #41 is merged.");

  // Asked again, the item takes its place back and the receipt is gone.
  set([publication]);
  expect(view.root.textContent).toContain("Needs your action · 1");
  set([]);
  expect(view.root.textContent).toContain("Recent outcomes · 0");
  view.dispose();
});

test("an item settled elsewhere leaves no receipt, and another person's scope sees none", async () => {
  const { view, set, press } = await inbox(["work.read", "work.operate"]);
  set([]);
  expect(view.root.textContent).toContain("Recent outcomes · 0");
  set([publication]);
  await press("Publish");
  await until(() => view.detail.textContent?.includes("Publish recorded"));
  set([], row, { scopeEpoch: 7 });
  expect(view.root.textContent).toContain("Recent outcomes · 0");
  view.dispose();
});

const pull: ViewerRowUpdate = {
  workId: "pull:github.com:1001:7",
  repoId: REPO,
  prNumber: 7,
  title: "Export report",
  state: "ready-to-merge",
  evidenceRevision: 1,
  updatedAtMs: NOW,
};
const ready: ViewerInboxItem = {
  ...publication,
  inboxId: "merge-ready:x",
  workId: pull.workId,
  category: "merge-ready",
  summary: "Ready to merge: PR #7 · Export report",
};

test("a ready pull request can be merged on its card, by those who may", async () => {
  const may = await inbox(["work.read", "work.merge"], ready, pull);
  await until(() => may.asked.length > 0);
  expect(may.asked).toEqual([`merge.show ${pull.workId}`]);
  expect(
    may.view.detail.querySelector(".merge-standing:not([hidden])"),
  ).not.toBeNull();
  expect(may.view.detail.textContent).toContain(
    "If this commit can be merged now, a Merge button stands below.",
  );
  may.view.dispose();

  const reads = await inbox(["work.read"], ready, pull);
  expect(
    reads.view.detail.querySelector(".merge-standing:not([hidden])"),
  ).toBeNull();
  expect(reads.view.detail.textContent).not.toContain("After you press");
  expect(reads.view.detail.textContent).toContain(
    "Your access does not allow this here.",
  );
  expect(reads.asked).toEqual([]);
  reads.view.dispose();
});

test("work held after a refused result says why and is released on its card", async () => {
  const held: ViewerInboxItem = {
    ...publication,
    inboxId: "refused:abc",
    category: "budget-exhausted",
    summary:
      "Publication refused — The approved branch is missing. (#22 · Export report)",
  };
  const { view, set, press, asked } = await inbox(
    ["work.read", "work.operate"],
    held,
    {
      ...row,
      blockerKinds: ["hold"],
      reason: "On hold. The approved branch is missing.",
    },
  );
  expect(view.detail.querySelector("h2")?.textContent).toBe(
    "Release “Export report”?",
  );
  expect(view.detail.textContent).toContain("The approved branch is missing.");
  expect(view.detail.querySelector("form")?.closest("[hidden]")).not.toBeNull();
  await press("Release");
  expect(asked).toEqual([]);
  await press("Release it");
  await until(() => asked.length > 0);
  expect(asked).toEqual(["work.release"]);
  set([]);
  expect(view.detail.textContent).toContain("You · Release");
  view.dispose();
});

test("a release is for a person, so another principal is not promised one", async () => {
  const { view, set } = await inbox(["work.read", "work.operate"], {
    ...publication,
    inboxId: "refused:abc",
    category: "budget-exhausted",
    summary: "Publication refused — Missing. (#22 · Export report)",
  });
  expect(view.detail.textContent).toContain("After you press Release");
  set(
    [
      {
        ...publication,
        inboxId: "refused:abc",
        category: "budget-exhausted",
        summary: "Publication refused — Missing. (#22 · Export report)",
      },
    ],
    row,
    {
      authority: {
        ...hello,
        principalKind: "service",
        capabilities: ["work.read", "work.operate"],
      } as never,
    },
  );
  expect(view.detail.textContent).not.toContain("After you press Release");
  view.dispose();
});

test("a Publish that the person may not read is not promised", async () => {
  const { view } = await inbox(["work.operate"]);
  expect(view.detail.textContent).not.toContain("After you press");
  expect(view.detail.textContent).toContain(
    "Your access does not allow this here.",
  );
  view.dispose();
});

test("the feed may drop an item before the Hub's reply: its press still ends in a receipt", async () => {
  const { view, set, press, asked, holdReply } = await inbox([
    "work.read",
    "work.operate",
  ]);
  const answer = holdReply();
  await press("Publish");
  await until(() => asked.length > 0);
  set([]);
  expect(view.detail.textContent).not.toContain("no longer in your Inbox");
  answer();
  // No further news from the feed is needed.
  await until(() => !!view.detail.textContent?.includes("You · Publish"));
  expect(view.root.textContent).toContain("Recent outcomes · 1");
  expect(view.root.textContent).not.toContain("Needs your action · 1");
  view.dispose();
});

test("a press the Hub did not record leaves no receipt for an item that is gone", async () => {
  const { view, set, press, asked, holdReply } = await inbox([
    "work.read",
    "work.operate",
  ]);
  const answer = holdReply();
  await press("Publish");
  await until(() => asked.length > 0);
  set([]);
  answer(new Error("offline"));
  await until(() => !view.detail.textContent?.includes("Recording decision"));
  set([]);
  expect(view.detail.textContent).not.toContain("Decision receipt");
  expect(view.root.textContent).toContain("Recent outcomes · 0");
  view.dispose();
});

test("Retry and Merge end in receipts too, the newest first", async () => {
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
    const spent: ViewerInboxItem = {
      ...publication,
      inboxId: "exhausted:abc",
      category: "budget-exhausted",
      summary: "Attempts spent: #22 · Export report",
    };
    const control = {
      workId: pull.workId,
      repoId: REPO,
      prNumber: 7,
      title: "Export report",
      evidenceRevision: 1,
      headSha: "a".repeat(40),
      baseRef: "main",
      comparison: {
        baseSha: "b".repeat(40),
        files: [{ path: "src/export.ts" }],
        checks: [],
      },
      button: "merge",
      waitsFor: [],
    } as unknown as MergeControl;
    const { view, set, press, asked, holdReply } = await inbox(
      ["work.read", "work.operate", "work.merge"],
      spent,
      row,
      [control],
    );
    await press("Retry");
    await press("Retry it");
    await until(() => asked.includes("work.retry"));
    set([ready], pull);
    await until(() => !!view.root.textContent?.includes("Recent outcomes · 1"));
    set([ready], pull, {}, ready.inboxId);
    await press("Merge");
    // A close notification from a previously canceled dialog can arrive
    // after the person opens it again.
    view.detail.querySelector("dialog")?.dispatchEvent(new Event("close"));
    const answer = holdReply();
    const confirm = view.detail.querySelector<HTMLButtonElement>(
      "[data-confirm-merge]",
    );
    confirm?.click();
    await until(() => asked.includes("merge.wish"));
    set([], pull, {}, ready.inboxId);
    answer();
    await until(() => !!view.root.textContent?.includes("Recent outcomes · 2"));
    expect(
      [...view.root.querySelectorAll(".inbox-rows .inbox-row")].map(
        ({ textContent }) => /PR #7/.test(textContent ?? ""),
      ),
    ).toEqual([true, false]);
    expect(kept.size).toBe(0);
    view.dispose();
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("Retry confirmation closes if the evidence revision changes", async () => {
  const spent: ViewerInboxItem = {
    ...publication,
    category: "budget-exhausted",
    inboxId: "exhausted:abc",
  };
  const { view, set, press, asked } = await inbox(
    ["work.read", "work.operate"],
    spent,
  );
  try {
    await press("Retry");
    const confirm = view.detail.querySelector<HTMLButtonElement>(
      ".quick-actions .primary",
    );
    expect(confirm).not.toBeNull();
    set([spent], { ...row, evidenceRevision: 2 });
    expect(view.detail.querySelector(".quick-actions .primary")).toBeNull();
    confirm?.click();
    expect(asked).toEqual([]);
    await press("Retry");
    await press("Retry it");
    expect(asked).toEqual(["work.retry"]);
  } finally {
    view.dispose();
  }
});

test("late approval receipt belongs to the old card", async () => {
  const { view, set, press, asked, holdReply } = await inbox([
    "work.read",
    "work.operate",
  ]);
  try {
    const reply = holdReply();
    await press("Publish");
    await until(() => asked.includes("work.publication.decide"));
    const next = {
      ...publication,
      inboxId: "publication:another",
      occurrenceId: "publication:another",
      summary: "Draft pull request waits for approval: #22 · Different result",
    };
    set([next], row, {}, next.inboxId);
    reply();
    await Promise.resolve();
    await Promise.resolve();
    set([], row, {}, "publication:another");
    expect(view.detail.textContent).not.toContain("Decision receipt");
  } finally {
    view.dispose();
  }
});

test("switching Retry cards at the same revision rewires the confirmation", async () => {
  const first: ViewerInboxItem = {
    ...publication,
    category: "budget-exhausted",
    inboxId: "exhausted:first",
  };
  const second = { ...first, inboxId: "exhausted:second" };
  const { view, set, press, asked } = await inbox(
    ["work.read", "work.operate"],
    first,
  );
  try {
    set([first, second], row, {}, second.inboxId);
    await press("Retry");
    expect(
      view.detail.querySelector(".quick-actions .primary")?.textContent,
    ).toBe("Retry it");
    await press("Retry it");
    expect(asked).toEqual(["work.retry"]);
  } finally {
    view.dispose();
  }
});

test("another occurrence cannot repeat an unanswered Retry", async () => {
  const first: ViewerInboxItem = {
    ...publication,
    category: "budget-exhausted",
    inboxId: "exhausted:first",
  };
  const second = { ...first, inboxId: "exhausted:second" };
  const { view, set, press, holdReply } = await inbox(
    ["work.read", "work.operate"],
    first,
  );
  try {
    const reply = holdReply();
    await press("Retry");
    await press("Retry it");
    reply(new Error("reply lost"));
    await until(() =>
      Boolean(view.detail.textContent?.includes("Repeat the same request")),
    );
    set([first, second], row, {}, second.inboxId);
    expect(view.detail.textContent).not.toContain("Repeat the same request");
    set([first, second], row, {}, first.inboxId);
    expect(view.detail.textContent).toContain("Repeat the same request");
  } finally {
    view.dispose();
  }
});
