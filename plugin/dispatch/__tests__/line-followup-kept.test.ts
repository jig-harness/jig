/**
 * line-followup-kept.ts: a tick that read a repository but not its pull
 * requests keeps the follow-up needs the line before held, so a need neither
 * leaves the line, closes nor opens again with a new framing.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { LineNeed, LineSnapshot } from "../lib/dashboard-contract.ts";
import { keepFollowupNeeds } from "../lib/line-followup-kept.ts";
import { leftNeeds } from "../lib/need-leaves.ts";
import { recordNeedRows } from "../lib/need-rows.ts";
import { closeStateDb, stateDb } from "../lib/state.ts";
import { buildLine } from "../lib/line.ts";
import { input, REPO } from "./line-fixtures.ts";

const T = (minute: number): string =>
  `2026-11-23T10:${String(minute).padStart(2, "0")}:00.000Z`;

function need(fields: Partial<LineNeed> = {}): LineNeed {
  return {
    cause: "needs-person",
    stage: "followup",
    repo: REPO,
    target: "PR #7",
    pr: 7,
    item: null,
    url: null,
    title: "Merged work",
    since: T(0),
    reason: "a terminal could not report",
    decisions: [],
    notified: null,
    workspaces: [],
    ...fields,
  };
}

/** A line holding `needs`, as `buildLine` makes one for an empty read. */
function lineOf(needs: LineNeed[]): LineSnapshot {
  return { ...buildLine(input({ reports: [] })), needs };
}

const UNREAD = new Set([REPO]);

describe("keepFollowupNeeds", () => {
  it("keeps the follow-up needs of a repository whose pull requests did not read, as they were", () => {
    const held = need({ since: T(1), reason: "kept reason" });
    const kept = keepFollowupNeeds(lineOf([]), lineOf([held]), UNREAD);
    expect(kept.needs).toEqual([held]);
  });

  it("keeps nothing when the pull requests read", () => {
    const line = lineOf([]);
    expect(keepFollowupNeeds(line, lineOf([need()]), new Set())).toBe(line);
  });

  it("keeps nothing without a line before", () => {
    const line = lineOf([]);
    expect(keepFollowupNeeds(line, null, UNREAD)).toBe(line);
  });

  it("keeps a follow-up need beside a fresh need of another stage for the same target", () => {
    const held = need({ since: T(1) });
    const other = need({ stage: "drive", since: T(5) });
    const kept = keepFollowupNeeds(lineOf([other]), lineOf([held]), UNREAD);
    expect(kept.needs).toEqual([other, held]);
  });

  it("adds no second need when the fresh line holds the same one", () => {
    const now = need({ since: T(5) });
    const kept = keepFollowupNeeds(
      lineOf([now]),
      lineOf([need({ since: T(1) })]),
      UNREAD,
    );
    expect(kept.needs).toEqual([now]);
  });

  it("leaves other repositories and other stages as they are", () => {
    const pickup = need({ stage: "pickup", target: "ENG-4", pr: null });
    const elsewhere = need({ repo: "other/repo" });
    const own = need({ target: "PR #9", pr: 9, cause: "stalled" });
    const kept = keepFollowupNeeds(
      lineOf([own]),
      lineOf([pickup, elsewhere, need()]),
      UNREAD,
    );
    expect(kept.needs.map((n) => `${n.repo} ${n.target} ${n.stage}`)).toEqual([
      `${REPO} PR #9 followup`,
      `${REPO} PR #7 followup`,
    ]);
  });
});

describe("a follow-up need through a tick that cannot read the pull requests", () => {
  let root = "";
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "jig-followup-kept-"));
  });
  afterEach(() => {
    closeStateDb(root);
    rmSync(root, { recursive: true, force: true });
  });

  it("neither leaves the line nor writes a close or a second open row", () => {
    const held = need();
    let before = lineOf([held]);
    recordNeedRows(stateDb(root), before.needs, T(1));
    // Two ticks whose pull-request read failed plan no follow-up; a third reads them and still finds the cause.
    for (const minute of [2, 3]) {
      const written = keepFollowupNeeds(lineOf([]), before, UNREAD);
      expect(leftNeeds(before.needs, written.needs)).toEqual([]);
      recordNeedRows(stateDb(root), written.needs, T(minute));
      before = written;
    }
    recordNeedRows(stateDb(root), lineOf([held]).needs, T(4));
    const rows = (
      stateDb(root)
        .query(
          "SELECT row FROM log WHERE json_extract(row, '$.event') IN ('need-opened', 'need-closed') ORDER BY seq",
        )
        .all() as Array<{ row: string }>
    ).map((r) => JSON.parse(r.row).event);
    expect(rows).toEqual(["need-opened"]);
  });

  it("leaves once a tick that read the pull requests no longer plans it", () => {
    const before = lineOf([need()]);
    const written = keepFollowupNeeds(lineOf([]), before, new Set());
    expect(leftNeeds(before.needs, written.needs)).toEqual([need()]);
  });
});
