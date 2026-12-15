/**
 * Opposing edits: what counts as an undo, what is only overlap, and how a
 * path warns and recovers.
 */
import { describe, expect, it } from "bun:test";
import { analysePaths } from "./edits.ts";
import type { Change } from "./evidence.ts";
import { DAY } from "./measures.ts";
import { DEFAULT_PROTOCOL as P } from "./protocol.ts";
import { both, edit, Line, PATH } from "./scenarios.ts";
import { build, ids, parsed, run, runRaw } from "./test-helpers.ts";

const T0 = Date.parse("2026-03-02T00:00:00Z");

function touch(
  id: string,
  owner: string,
  day: number,
  removed: string[],
  added: string[],
  extra: Partial<Change> = {},
): Change {
  return {
    id,
    owner,
    workload: "feature",
    scope: "api",
    started: T0,
    ended: T0 + DAY,
    outcome: "merged",
    edits: [{ path: "a.ts", at: T0 + day * DAY, removed, added }],
    ...extra,
  };
}
const paths = (cs: Change[]) => analysePaths(cs, [], T0 + 30 * DAY, P);

describe("undo against overlap", () => {
  it("is not an undo when two changes only touch the same file", () => {
    const [path] = paths([
      touch("a", "alice", 1, [], ["l1"]),
      touch("b", "bob", 2, [], ["l2"]),
      touch("c", "alice", 3, ["z"], ["l3"]),
    ]);
    expect(path?.undos).toEqual([]);
    expect(path?.overlap).toBe(3);
    expect(path?.status).toBe("none");
  });

  it("is an undo when a later change reverses enough of the lines", () => {
    const [path] = paths([
      touch("a", "alice", 1, ["x"], ["y"]),
      touch("b", "bob", 2, ["y"], ["x"]),
    ]);
    expect(path?.undos).toEqual([
      { a: "a", b: "b", at: T0 + 2 * DAY, kind: "opposed" },
    ]);
    expect(path?.overlap).toBe(0);
  });

  it("needs the declared share of the lines, and a later change", () => {
    const small = paths([
      touch("a", "alice", 1, ["x", "w"], ["y", "v"]),
      touch("b", "bob", 2, ["y"], []),
    ]);
    expect(small[0]?.undos).toEqual([]);
    const earlier = paths([
      touch("a", "alice", 2, ["x"], ["y"]),
      touch("b", "bob", 1, ["y"], ["x"]),
    ]);
    expect(earlier[0]?.undos[0]).toMatchObject({ a: "b", b: "a" });
  });

  it("keeps a stated revert and a self-correction apart from opposing edits", () => {
    const base = touch("a", "alice", 1, ["x"], ["y"]);
    const [revert] = paths([
      base,
      touch("b", "bob", 2, ["y"], ["x"], {
        reverts: { change: "a", reason: "wrong" },
      }),
    ]);
    expect(revert?.undos.map((u) => u.kind)).toEqual(["revert"]);
    const [self] = paths([base, touch("b", "alice", 2, ["y"], ["x"])]);
    expect(self?.undos.map((u) => u.kind)).toEqual(["self"]);
  });
});

describe("a path's warning", () => {
  it("needs two undos between different owners", () => {
    expect(ids(run(build("opposing-edits")))).toEqual([
      "rework:path:src/router.ts",
    ]);
    const line = new Line(6);
    for (let w = 0; w < 6; w++)
      line.fill(
        w,
        10,
        w === 2
          ? both(
              (c, s, j) => {
                if (j === 0) edit(PATH, ["x1"], ["a1"])(c, s, j);
              },
              (c, s, j) => {
                if (j === 3) edit(PATH, ["a1"], ["x1"])(c, s, j);
              },
            )
          : undefined,
      );
    const r = run(line);
    expect(r.analysis.paths[0]?.undos).toHaveLength(1);
    expect(ids(r)).toEqual([]);
  });

  it("does not warn for stated reverts, overlap or a person correcting themselves", () => {
    for (const name of ["stated-revert", "overlap-only"]) {
      const r = run(build(name));
      expect(ids(r)).toEqual([]);
    }
    const reverts = run(build("stated-revert"));
    expect(reverts.analysis.paths[0]?.undos.map((u) => u.kind)).toEqual([
      "revert",
      "revert",
    ]);
    expect(run(build("overlap-only")).analysis.paths[0]?.overlap).toBe(6);
  });

  it("is silent, not recovered, when nobody touches the path", () => {
    const r = run(build("opposing-edits"));
    expect(r.analysis.paths[0]).toMatchObject({
      status: "warning",
      latest: "silent",
    });
    expect(r.analysis.findings[0]?.signalMissing).toBe(true);
  });

  it("recovers after consecutive observed windows of edits with no undo", () => {
    const line = build("opposing-edits");
    // The line's last two windows get an edit to the path, each by one change, none undoing another.
    for (const [week, lines] of [
      [4, "p"],
      [5, "q"],
    ] as const)
      for (const c of line.changes.filter(
        (x) => String(x.id) === `api-w${week}-0`,
      ))
        edit(PATH, [], [`${lines}1`])(c, Date.parse(c.started as string), 0);
    const r = run(line);
    expect(r.analysis.paths[0]?.status).toBe("recovered");
    expect(r.analysis.findings[0]).toMatchObject({
      state: "recovered",
      signalMissing: false,
    });
  });

  it("holds the warning when edits were not collected for the window", () => {
    const line = build("opposing-edits");
    for (const c of line.changes.filter((x) => /-w[45]-/.test(String(x.id))))
      delete c.edits;
    const e = parsed(line);
    expect(e.changes.some((c) => c.edits === undefined)).toBe(true);
    const r = runRaw(line.evidence());
    expect(r.analysis.paths[0]?.status).toBe("warning");
    expect(r.analysis.paths[0]?.latest).toBe("unknown");
  });
});
