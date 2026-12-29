// Scope: Work, Merge, PR page, and Inbox UI surfaces show the shared
// non-required failed check wording and never misrepresent the PR as all green.
import { expect, test } from "bun:test";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
import { entryRow } from "../inbox-card.ts";
import { titleOf, whyOf } from "../inbox-words.ts";
import { mergeProof } from "../merge-detail.ts";
import { candidate } from "../merge-order.ts";
import { mergeList } from "../merge-view.ts";
import { WorkActions } from "../work-actions.ts";
import { WorkDetail } from "../work-detail.ts";
import { tableRow } from "../work-table.ts";
import { until, useDocument } from "./dom.ts";
import { NOW, ready as makeReady, scope } from "./fixtures.ts";
import {
  inbox,
  mergeable,
  pull as inboxPull,
  ready as inboxReady,
} from "./inbox-fixture.ts";
import { REPO, writesFixture } from "./personal-fixtures.ts";

useDocument();

const NOTE_1 = "Ready to merge. One check failed that isn't required: lint.";
const NOTE_3 =
  "Ready to merge. 3 checks failed that aren't required: lint, coverage, docs.";
const NOTE_UNKNOWN =
  "Ready to merge. A check failed that isn't required, and its name is not known.";

const readyPull = (reason?: string): ViewerRowUpdate => ({
  ...makeReady,
  workId: "pull:github.com:1001:41",
  repoId: REPO,
  prNumber: 41,
  mergeTarget: {
    forgeId: "github",
    repoId: REPO,
    pullId: "41",
    prNumber: 41,
    headSha: "1".repeat(40),
    baseSha: "b".repeat(40),
    baseRef: "main",
    evidenceRevision: makeReady.evidenceRevision,
  },
  title: "Tighten webhook timeout handling",
  ciStatus: "passed",
  unresolvedThreadCount: 0,
  mergeableState: reason ? "unknown" : "clean",
  ...(reason ? { reason } : {}),
});

test("Work list row shows the non-required check note and qualifies Checks", () => {
  const ctx = {
    now: NOW,
    listed: false,
    hosts: new Map<string, string>(),
    selected: undefined,
  };
  const clean = tableRow(readyPull(), ctx);
  expect(clean.querySelector(".ready-check-note")).toBeNull();
  expect(clean.textContent).toContain("Checks Passed");

  for (const note of [NOTE_1, NOTE_3, NOTE_UNKNOWN]) {
    const row = tableRow(readyPull(note), ctx);
    expect(row.textContent).toContain("Ready to merge");
    expect(row.querySelector(".ready-check-note")?.textContent).toBe(note);
    expect(row.textContent).toContain("Required checks Passed");
    expect(row.textContent).not.toContain("Checks Passed");
  }
});

test("Merge list row stays Ready and names the failed non-required check(s)", () => {
  const render = (reason?: string) => {
    const row = readyPull(reason);
    const entry = candidate(row, "ready", new Map());
    return mergeList(
      {
        suggested: [entry],
        tracking: [],
        selected: undefined,
        ranked: true,
        paged: false,
      },
      NOW,
    );
  };
  const cleanText = render()
    .map((el) => el.textContent)
    .join(" ");
  expect(cleanText).not.toContain("isn't required");

  for (const note of [NOTE_1, NOTE_3, NOTE_UNKNOWN]) {
    const nodes = render(note);
    const text = nodes.map((el) => el.textContent).join(" ");
    expect(text).toContain("Ready");
    expect(text).toContain(note);
  }
});

test("Merge detail page and merge proof name the failed check and never claim all checks passed", async () => {
  const row = readyPull(NOTE_1);
  expect(mergeProof(row, true)?.textContent).toContain(
    "Required checks passed",
  );
  expect(mergeProof(row, true)?.textContent).not.toContain("Checks passed");
  expect(mergeProof(readyPull(), true)?.textContent).toContain("Checks passed");

  const ctrl = mergeable({
    workId: row.workId,
    prNumber: 41,
    comparison: {
      baseSha: "b".repeat(40),
      files: [{ path: "src/a.ts" }],
      checks: [
        { name: "tests", required: true, status: "passed" },
        { name: "lint", required: false, status: "failed" },
      ],
    },
  });

  const fixture = await writesFixture();
  fixture.rows(row);
  fixture.hub.row = row;
  fixture.viewer.merge = async () => ({
    grantRevision: scope.grantRevision,
    grantExpiresAtMs: scope.grantExpiresAtMs,
    serverTimeMs: NOW,
    items: [ctrl],
  });
  const detail = new WorkDetail(
    fixture.viewer,
    new WorkActions(fixture.viewer, fixture.writes),
  );
  detail.update(
    fixture.state,
    { section: "merge", workId: row.workId },
    undefined,
    "Recommended first",
  );
  await until(
    () =>
      detail.root.querySelector("[data-merge-status]")?.textContent !==
      "Checking again",
  );
  expect(detail.root.querySelector(".ready-check-note")?.textContent).toBe(
    NOTE_1,
  );
  expect(detail.root.textContent).toContain(
    "Required checks and review passed.",
  );
  expect(detail.root.textContent).not.toContain("Checks and review passed.");
  detail.update(fixture.state, { section: "work", workId: row.workId });
  expect(detail.root.textContent).toContain(NOTE_1);
  expect(detail.root.textContent).toContain("Required checks passed");
  expect(detail.root.textContent).not.toContain("Checks passed");
  detail.dispose();
});

test("Inbox list and opened card show the exact shared wording and preserve PR title", async () => {
  const itemWith = (note: string): ViewerInboxItem => ({
    ...inboxReady,
    summary: `${note} — PR #7 · Export report`,
  });
  for (const note of [NOTE_1, NOTE_3, NOTE_UNKNOWN]) {
    const item = itemWith(note);
    expect(titleOf(item)).toBe("Merge “Export report”?");
    expect(whyOf(item)).toBe(note);
    const listRow = entryRow(
      { item, stage: "Ready" },
      { row: { ...inboxPull, reason: note }, host: undefined },
      { opened: false, now: NOW },
    );
    expect(listRow.querySelector(".ready-check-note")?.textContent).toBe(note);
  }

  // Title spoofing guard: a clean PR whose title mimics the wording stays clean.
  const spoof: ViewerInboxItem = {
    ...inboxReady,
    summary: `Ready to merge: PR #7 · ${NOTE_1}`,
  };
  expect(whyOf(spoof)).toBe(
    "Its checks and review requirements are met for this commit.",
  );

  // Opened Inbox card shows the note in .inbox-why and qualifies MergeActions.
  const opened = await inbox(
    ["work.read", "work.merge"],
    itemWith(NOTE_3),
    { ...inboxPull, reason: NOTE_3 },
    [
      mergeable({
        occurrenceId: inboxReady.occurrenceId ?? inboxReady.inboxId,
      }),
    ],
  );
  await until(
    () =>
      opened.view.detail.querySelector("[data-merge-status]")?.textContent !==
      "Checking again",
  );
  expect(opened.view.detail.querySelector(".inbox-why")?.textContent).toBe(
    NOTE_3,
  );
  expect(opened.view.detail.textContent).not.toContain(
    "Checks and review passed.",
  );
  opened.view.dispose();
});
