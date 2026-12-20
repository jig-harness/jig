// Scope: what one row says about an issue on its way to a pull request, and the
// buttons that ask a running attempt to end.
import { expect, test } from "bun:test";
import type { ViewerRowUpdate } from "@jig/protocol/contract";
import { HubActions } from "../hub-actions.ts";
import { ViewerError } from "../protocol.ts";
import { openRows, rowMatches } from "../query.ts";
import { progress, reasonText, statusBadges } from "../record-presentation.ts";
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
    return [step, root?.querySelectorAll(".done").length];
  };
  expect(at({ ...running, state: "queued" })).toEqual(["Offered", 0]);
  expect(at(running)).toEqual(["Running", 1]);
  expect(at(approval)).toEqual(["Approval", 2]);
  expect(at(opened)).toEqual([undefined, 4]);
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
  expect(text.textContent).not.toContain("09:55:54.24Z");
  expect(text.textContent).toContain("2026");
});

test("rows the Hub does not sort start with what waits for a person", () => {
  const row = (workId: string, change: Partial<ViewerRowUpdate>) => ({
    ...running,
    workId,
    state: "waiting" as const,
    ...change,
  });
  const rows = [
    row("old", {}),
    row("new", { updatedAtMs: NOW + 5 }),
    row("offered", { state: "queued" }),
    row("merged", { state: "merged" }),
    row("running", { state: "running" }),
    row("decide", { blockerKinds: ["human-decision"] }),
  ];
  expect(openRows(rows).map(({ workId }) => workId)).toEqual([
    "decide",
    "running",
    "offered",
    "new",
    "old",
  ]);
  for (const [text, found] of [
    ["app-12", true],
    ["issue:APP-12", true],
    ["totals", true],
    ["example/app", true],
    ["APP-13", false],
    ["APP-1", false],
    ["issue:totals", false],
    ["title:app-12", false],
    ["title:Round", true],
    ["epic:EPIC-4", false],
  ] as const)
    expect([text, rowMatches(running, text)]).toEqual([text, found]);
});

test("a number finds that pull request or issue, and an epic finds its work", () => {
  const seventy = { ...ready, prNumber: 70 };
  const issue = { ...running, issueKey: "7", epicId: "EPIC-4" };
  for (const text of ["example/app#7", "app#7", "#7", "7"])
    expect([
      text,
      ...[ready, issue, seventy].map((row) => rowMatches(row, text)),
    ]).toEqual([text, true, true, false]);
  expect(rowMatches(ready, "other#7")).toBe(false);
  for (const text of ["epic:EPIC-4", "epic-4"])
    expect([text, rowMatches(issue, text)]).toEqual([text, true]);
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
  actions.update(fixture.state, running);
  find(actions.root, "Stop attempt")?.click();
  expect(sent).toEqual([]);
  const question = actions.root.querySelector(".quick-actions")?.textContent;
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
        workId: running.workId,
        idempotencyKey: expect.any(String),
        reason: "Asked from the dashboard",
      },
    ],
  ]);
  // A Hub that does not serve a request's outcome is asked once, without an error.
  for (let version = 0; version < 2; version += 1) {
    actions.update(fixture.set({}), running);
    await until(() => asked === 1 && !find(actions.root, "Check outcome"));
  }
  expect(actions.root.querySelector(".form-error")).toBeNull();
  actions.update(fixture.set({}), { ...running, blockerKinds: ["stopped"] });
  expect(actions.root.textContent).not.toContain("Stop: recorded");
  expect(find(actions.root, "Stop attempt")).toBeUndefined();
  expect(find(actions.root, "Release")).toBeDefined();
});
