// Scope: what one row says about an issue on its way to a pull request, and the
// buttons that ask a running attempt to end.
import { expect, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { timestamp } from "../dom.ts";
import { HubActions } from "../hub-actions.ts";
import { ViewerError } from "../protocol.ts";
import {
  approvalSummary,
  progress,
  pullFacts,
  reasonText,
  statusBadges,
} from "../record-presentation.ts";
import { until, useDocument } from "./dom.ts";
import { NOW, ready, scope } from "./fixtures.ts";
import { writesFixture } from "./personal-fixtures.ts";

useDocument();

const running: ViewerRowUpdate = {
  workId: "issue:1",
  repoId: "example/app",
  issueKey: "APP-12",
  title: "Round the totals",
  state: "running",
  evidenceRevision: 3,
  updatedAtMs: NOW,
};
const approval: ViewerRowUpdate = {
  ...running,
  state: "waiting",
  blockerKinds: ["human-decision"],
};
const opened: ViewerRowUpdate = {
  ...running,
  state: "waiting",
  linkedPulls: [
    {
      forgeId: "forge",
      pullId: "pull7",
      headSha: "a".repeat(40),
      baseSha: "b".repeat(40),
      baseRef: "main",
      evidenceRevision: 1,
      repoId: "example/app",
      prNumber: 7,
      state: "draft",
      linkSource: "dispatcher",
      url: "https://github.com/example/app/pull/7",
    },
  ],
};
const tags = (row: ViewerRowUpdate) =>
  [...statusBadges(row, NOW).querySelectorAll(".tag")].map(
    (tag) => tag.textContent,
  );

test("a row tells an attempt asked to end from one that ended", () => {
  expect(tags(running)).toEqual(["Running"]);
  expect(tags({ ...running, blockerKinds: ["stopped"] })).toEqual([
    "Stop requested",
  ]);
  expect(tags({ ...running, blockerKinds: ["hold"] })).toEqual([
    "Hold requested",
  ]);
  expect(
    tags({ ...running, state: "stopped", blockerKinds: ["stopped"] }),
  ).toEqual(["Stopped"]);
  expect(tags({ ...approval, blockerKinds: ["hold"] })).toEqual(["On hold"]);
  expect(tags(approval)).toEqual(["Waiting for approval"]);
  // A pull request keeps what its merge state says.
  expect(tags(ready)).toEqual(["Ready to merge"]);
});

test("the steps show how far an issue is, and link the pull request", () => {
  const at = (row: ViewerRowUpdate) => {
    const root = progress(row);
    const step = root?.querySelector("[aria-current]")?.textContent;
    const names = [...(root?.querySelectorAll("li") ?? [])].map(
      (item) => item.textContent,
    );
    const done = [...(root?.querySelectorAll("li.done") ?? [])].map(
      (item) => item.textContent,
    );
    return { step, names, done };
  };
  expect(at({ ...running, state: "queued" })).toEqual({
    step: "Offered",
    names: ["Offered", "Running", "Draft PR"],
    done: [],
  });
  expect(at(running)).toEqual({
    step: "Running",
    names: ["Offered", "Running", "Draft PR"],
    done: ["Offered"],
  });
  expect(at(approval)).toEqual({
    step: "Approval",
    names: ["Offered", "Running", "Approval", "Draft PR"],
    done: ["Offered", "Running"],
  });
  expect(at(opened)).toEqual({
    step: undefined,
    names: ["Offered", "Running", "Draft PR"],
    done: ["Offered", "Running", "Draft PR"],
  });
  expect(progress(opened)?.querySelector("a")?.href).toBe(
    "https://github.com/example/app/pull/7",
  );
  // A linked pull request that no attempt opened is not a result.
  const linked = opened.linkedPulls?.map((pull) => ({
    ...pull,
    linkSource: "manual" as const,
  }));
  expect(progress({ ...opened, linkedPulls: linked ?? [] })).toBeUndefined();
  expect(progress(ready)).toBeUndefined();
});

test("pull facts say one comment and one file in the singular", () => {
  const facts = (row: Parameters<typeof pullFacts>[0]) =>
    [...pullFacts(row).querySelectorAll("li")].map((item) => item.textContent);
  expect(
    facts({
      author: "example",
      isDraft: true,
      requestedReviewers: ["reviewer"],
      mergeableState: "clean",
      ciStatus: "passed",
      commentCount: 1,
      unresolvedThreadCount: 2,
      additions: 10,
      deletions: 3,
      changedFiles: 1,
    }),
  ).toEqual([
    "Draft",
    "By example",
    "Review requested from reviewer",
    "Mergeability clean",
    "Required checks passed",
    "1 comment",
    "2 unresolved",
    "+10",
    "−3",
    "1 file",
  ]);
  expect(facts({ commentCount: 3, changedFiles: 12 })).toEqual([
    "3 comments",
    "12 files",
  ]);
  expect(facts({ commentCount: 0, changedFiles: 0 })).toEqual([
    "0 comments",
    "0 files",
  ]);
});

test("a reason keeps its commands whole and reads its times as local ones", () => {
  const text = reasonText(
    "Ends at 2026-12-20T09:55:54.24Z. `proposals` shows it: `bun main.js approve 1`",
  );
  expect([...text.querySelectorAll("code")].map((c) => c.textContent)).toEqual([
    "proposals",
    "bun main.js approve 1",
  ]);
  expect(text.querySelector(".command")?.textContent).toBe(
    "bun main.js approve 1",
  );
  const local = timestamp(Date.parse("2026-12-20T09:55:54.24Z")).textContent;
  expect(text.textContent).toStartWith(`Ends at ${local}. `);
});

test("a row says once that a review is needed", async () => {
  const { state } = await writesFixture();
  const { mergeTarget } = ready;
  if (!mergeTarget) throw new Error("The fixture has no merge target");
  const text = (
    forgeDecision: "review-required" | "changes-requested",
    blockerKinds: NonNullable<ViewerRowUpdate["blockerKinds"]>,
  ) =>
    approvalSummary(
      {
        ...ready,
        // Approval has its own expiry, whatever the merge still waits for.
        mergeReadiness: "checking",
        checking: true,
        blockerKinds,
        approval: {
          target: mergeTarget,
          sourceRevision: 1,
          observedAtMs: NOW,
          expiresAtMs: NOW + 1_000,
          coverage: "partial",
          forgeDecision,
          jigRequirement: "unknown",
          jigReason: "unknown",
          humanHeadApproval: "unknown",
          blockersComplete: false,
          approvalWait: "unknown",
        },
      },
      state,
      true,
    )?.textContent;
  // With the blocker, the badge "Review needed" stands beside it.
  expect(text("review-required", ["review-needed"])).toBe(
    "Partial approval evidence",
  );
  expect(text("review-required", [])).toBe(
    "Forge review required · Partial approval evidence",
  );
  expect(text("changes-requested", ["review-needed"])).toBe(
    "Forge review changes requested · Partial approval evidence",
  );
});

const find = (root: HTMLElement, label: string) =>
  [...root.querySelectorAll("button")].find(
    (node) => node.textContent === label,
  );

test("Stop asks first, sends once, and leaves the rest to the row", async () => {
  const fixture = await writesFixture();
  const sent: [string, Record<string, unknown>][] = [];
  let asked = 0;
  Object.defineProperties(fixture.viewer, {
    change: {
      value: async (kind: string, payload: Record<string, unknown>) => {
        sent.push([kind, payload]);
        return { ...scope, requestId: "req-1", state: "recorded" };
      },
    },
    request: {
      value: () => {
        asked += 1;
        return Promise.reject(new ViewerError("not-found"));
      },
    },
  });
  const actions = new HubActions(fixture.viewer);
  // An older Hub does not say which attempt runs, so none can be named.
  actions.update(fixture.state, running);
  expect(find(actions.root, "Stop attempt")).toBeUndefined();
  expect(find(actions.root, "Hold")).toBeDefined();

  // The question was about attempt 1, which has made room for another.
  actions.update(fixture.state, { ...running, attempt: 1 });
  find(actions.root, "Stop attempt")?.click();
  const late = find(actions.root, "Stop it");
  actions.update(fixture.state, { ...running, attempt: 2 });
  late?.click();
  expect(find(actions.root, "Stop it")).toBeUndefined();
  find(actions.root, "Stop attempt")?.click();
  expect(sent).toEqual([]);
  const question = actions.root.querySelector(".quick-actions")?.textContent;
  expect(question).toContain("Stop attempt 2?");
  expect(question).toContain("when it next renews its lease");
  find(actions.root, "Cancel")?.click();
  expect(find(actions.root, "Hold")).toBeDefined();
  find(actions.root, "Stop attempt")?.click();
  find(actions.root, "Stop it")?.click();
  await until(() => !!actions.root.textContent?.includes("Stop: recorded"));
  expect(sent).toEqual([
    [
      "work.stop",
      {
        scope: "attempt",
        attempt: 2,
        workId: running.workId,
        idempotencyKey: expect.any(String),
        reason: "Asked from the dashboard",
      },
    ],
  ]);
  // A Hub that does not serve a request's outcome is asked once, without an error.
  for (let version = 0; version < 2; version += 1) {
    actions.update(fixture.set({}), { ...running, attempt: 2 });
    await until(() => asked === 1 && !find(actions.root, "Check outcome"));
  }
  expect(actions.root.querySelector(".form-error")).toBeNull();
  const stop = {
    holdId: "hold:1",
    kind: "stop",
    placedBy: "viewer",
  } as const;
  actions.update(fixture.set({}), {
    ...running,
    blockerKinds: ["stopped"],
    holds: [stop],
  });
  expect(actions.root.textContent).not.toContain("Stop: recorded");
  expect(find(actions.root, "Stop attempt")).toBeUndefined();
  expect(find(actions.root, "Release")).toBeDefined();
});

test("a failed follow-up offers a revision-bound retry", async () => {
  const fixture = await writesFixture();
  const sent: [string, Record<string, unknown>][] = [];
  Object.defineProperty(fixture.viewer, "change", {
    value: async (kind: string, payload: Record<string, unknown>) => {
      sent.push([kind, payload]);
      return { ...scope, requestId: "req-retry", state: "recorded" };
    },
  });
  const actions = new HubActions(fixture.viewer);
  const failed: ViewerRowUpdate = {
    ...running,
    state: "merged",
    reason: "Follow-up attempt 1 failed.",
    blockerKinds: [],
  };
  actions.update(fixture.state, failed);
  expect(find(actions.root, "Retry follow-up")).toBeUndefined();
  actions.update(fixture.state, { ...failed, attempt: 1 });
  find(actions.root, "Retry follow-up")?.click();
  find(actions.root, "Retry it")?.click();
  await until(() => sent.length === 1);
  expect(sent).toEqual([
    [
      "work.retry",
      {
        workId: failed.workId,
        attempt: 1,
        expectedEvidenceRevision: failed.evidenceRevision,
        idempotencyKey: expect.any(String),
        reason: "Asked from the dashboard",
      },
    ],
  ]);
  actions.update(fixture.state, {
    ...failed,
    reason: "Its follow-up is done.",
  });
  expect(find(actions.root, "Retry follow-up")).toBeUndefined();
  actions.dispose();
});
