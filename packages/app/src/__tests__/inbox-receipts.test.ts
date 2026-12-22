import { createHash } from "node:crypto";
import { expect, test } from "bun:test";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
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
) {
  const fixture = await writesFixture();
  const asked: string[] = [];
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
      return { requestId: "req-1", state: "recorded" };
    },
    merge: async (workId: string) => {
      asked.push(`merge.show ${workId}`);
      return { items: [], truncated: false };
    },
  } as unknown as LiveViewer;
  const view = new InboxView(fixture.state, fixture.writes, viewer);
  const set = (
    items: readonly ViewerInboxItem[],
    current: ViewerRowUpdate = shown,
    over: Partial<LiveState> = {},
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
    view.update(fixture.state, undefined, true);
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
  return { view, set, press, asked };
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

test("a ready pull request can be merged on its card, by those who may", async () => {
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
  const may = await inbox(["work.read", "work.merge"], ready, pull);
  await until(() => may.asked.length > 0);
  expect(may.asked).toEqual([`merge.show ${pull.workId}`]);
  expect(
    may.view.detail.querySelector(".merge-standing:not([hidden])"),
  ).not.toBeNull();
  expect(may.view.detail.textContent).toContain("After you press Merge");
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
    summary: "Publishing stopped: #22 · Export report",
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
