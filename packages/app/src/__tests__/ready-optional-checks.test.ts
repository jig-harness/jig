// Scope: Work, Merge, PR page, and Inbox UI surfaces show the shared
// non-required failed check wording and never misrepresent the PR as all green.
import { expect, test } from "bun:test";
import type { ViewerInboxItem, ViewerRowUpdate } from "@jig/protocol/contract";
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

const NOTE_1 = "1 non-required check failed: lint.";
const NOTE_3 = "3 non-required checks failed: lint, coverage, docs.";
const NOTE_UNKNOWN = "1 non-required check failed: name unknown.";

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
  expect(clean.querySelector(".ready-reason")).toBeNull();
  expect(clean.textContent).toContain("Required checks Passed");

  for (const note of [NOTE_1, NOTE_3, NOTE_UNKNOWN]) {
    const row = tableRow(readyPull(note), ctx);
    expect(row.textContent).toContain("Ready to merge");
    expect(row.querySelector(".ready-reason")?.textContent).toBe(note);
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
  expect(cleanText).not.toContain("non-required check");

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
  expect(mergeProof(readyPull(), true)?.textContent).toContain(
    "Required checks passed",
  );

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
  expect(detail.root.querySelector(".ready-reason")?.textContent).toBe(NOTE_1);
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

test("Inbox keeps the title with a misleading delimiter and shows the whole Work reason", async () => {
  const title = "Export report. — PR #7 · Follow-up";
  const item: ViewerInboxItem = {
    ...inboxReady,
    summary: `Ready to merge: PR #7 · ${title}`,
  };
  const reason =
    "1 non-required check failed: lint. Its due repair round holds one of the repair places.";
  const row = { ...inboxPull, mergeReadiness: "ready" as const, reason };
  expect(titleOf(item)).toBe(`Merge “${title}”?`);
  expect(whyOf(item)).toBe(
    "Its checks and review requirements are met for this commit.",
  );
  const opened = await inbox(["work.read", "work.merge"], item, row, [
    mergeable({ occurrenceId: item.occurrenceId ?? item.inboxId }),
  ]);
  expect(opened.view.detail.querySelector(".ready-reason")?.textContent).toBe(
    reason,
  );
  expect(opened.view.detail.querySelector(".inbox-ask h2")?.textContent).toBe(
    `Merge “${title}”?`,
  );
  opened.view.dispose();
});

test("Merge shows the whole ready reason including sentences after the check note", () => {
  const reason = `${NOTE_1} History coverage: partial. Its due repair round holds one of the repair places.`;
  const nodes = mergeList(
    {
      suggested: [candidate(readyPull(reason), "ready", new Map())],
      tracking: [],
      selected: undefined,
      ranked: true,
      paged: false,
    },
    NOW,
  );
  expect(
    nodes
      .flatMap((node) => [...node.querySelectorAll(".ready-reason")])
      .map((node) => node.textContent),
  ).toEqual([reason]);
});
