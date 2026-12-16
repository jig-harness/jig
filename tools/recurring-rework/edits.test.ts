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
import {
  build,
  ids,
  parsed,
  quietUndoWeek,
  run,
  runRaw,
  touchWeek,
  undoneWeek,
} from "./test-helpers.ts";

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

const lines = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => `${prefix}${i}`);

describe("what counts as an undo", () => {
  it("is not an undo when B rewrites A's lines into other lines", () => {
    const a = touch("a", "alice", 1, lines("r", 4), lines("a", 4));
    const rewrite = touch("b", "bob", 2, lines("a", 4), lines("n", 4));
    const [path] = paths([a, rewrite]);
    expect(path?.undos).toEqual([]);
    expect(path?.overlap).toBe(1);
  });

  it("needs the declared share on each side A has", () => {
    const a = touch("a", "alice", 1, lines("r", 5), lines("a", 5));
    const reverse = (n: number) =>
      touch("b", "bob", 2, lines("a", n), lines("r", n));
    expect(paths([a, reverse(2)])[0]?.undos).toEqual([]);
    expect(paths([a, reverse(3)])[0]?.undos).toHaveLength(1);
    // One side fully reversed, the other not at all.
    const added = touch("b", "bob", 2, lines("a", 5), []);
    expect(paths([a, added])[0]?.undos).toEqual([]);
  });

  it("lets the one side decide when A only added or only removed", () => {
    const added = touch("a", "alice", 1, [], lines("a", 2));
    expect(
      paths([added, touch("b", "bob", 2, lines("a", 2), [])])[0]?.undos,
    ).toHaveLength(1);
    const removed = touch("c", "alice", 1, lines("r", 2), []);
    expect(
      paths([removed, touch("d", "bob", 2, [], lines("r", 2))])[0]?.undos,
    ).toHaveLength(1);
  });
});

describe("one undo per undoing change", () => {
  it("counts a chain once per link, though D also matches A", () => {
    const swap = (id: string, owner: string, day: number, odd: boolean) =>
      touch(id, owner, day, odd ? ["y"] : ["x"], odd ? ["x"] : ["y"]);
    const [path] = paths([
      swap("a", "alice", 1, false),
      swap("b", "bob", 2, true),
      swap("c", "alice", 3, false),
      swap("d", "bob", 4, true),
    ]);
    expect(path?.undos.map((u) => `${u.b}>${u.a}`)).toEqual([
      "b>a",
      "c>b",
      "d>c",
    ]);
  });

  it("counts a change that undoes two earlier changes once, the latest", () => {
    const [path] = paths([
      touch("a1", "alice", 1, [], ["x1"]),
      touch("a2", "carol", 2, [], ["x2"]),
      touch("b", "bob", 3, ["x1", "x2"], []),
    ]);
    expect(path?.undos.map((u) => `${u.b}>${u.a}`)).toEqual(["b>a2"]);
  });

  it("prefers the change a revert names", () => {
    const [path] = paths([
      touch("a1", "alice", 1, [], ["x1"]),
      touch("a2", "carol", 2, [], ["x2"]),
      touch("b", "bob", 3, ["x1", "x2"], [], {
        reverts: { change: "a1", reason: "wrong" },
      }),
    ]);
    expect(path?.undos).toMatchObject([{ a: "a1", b: "b", kind: "revert" }]);
  });
});

describe("undos far apart", () => {
  /** Two opposed undos, weeks 2 and 8; optionally the path is edited without an undo in weeks 4 and 5. */
  function months(between: boolean): Line {
    const line = new Line(10);
    for (let w = 0; w < 10; w++) {
      if (w === 2) undoneWeek(line, w, ["x1"], ["a1"]);
      else if (w === 8) undoneWeek(line, w, ["y1"], ["b1"]);
      else if (between && (w === 4 || w === 5)) touchWeek(line, w, [`t${w}`]);
      else line.fill(w, 10);
    }
    return line;
  }

  it("do not warn once clear windows came between them", () => {
    const r = run(months(true));
    expect(r.analysis.paths[0]?.undos).toHaveLength(2);
    expect(ids(r)).toEqual([]);
  });

  it("warn when windows in which nobody touched the path came between them", () => {
    expect(ids(run(months(false)))).toEqual(["rework:path:src/router.ts"]);
  });
});

describe("a path that returns", () => {
  it("counts the return after a recovery", () => {
    const line = new Line(12);
    for (let w = 0; w < 12; w++) {
      if (w === 2) undoneWeek(line, w, ["x1"], ["a1"]);
      else if (w === 3) undoneWeek(line, w, ["y1"], ["b1"]);
      else if (w === 4 || w === 5) touchWeek(line, w, [`t${w}`]);
      else if (w === 8) undoneWeek(line, w, ["z1"], ["c1"]);
      else if (w === 9) undoneWeek(line, w, ["u1"], ["d1"]);
      else line.fill(w, 10);
    }
    const r = run(line);
    expect(r.analysis.paths[0]).toMatchObject({
      status: "warning",
      returns: 1,
    });
    expect(r.analysis.findings[0]?.returns).toBe(1);
  });
});

describe("a stated revert or a self-correction is an edit, not opposition", () => {
  for (const kind of ["self", "revert"] as const) {
    it(`lets a warning recover through windows holding only a ${kind}`, () => {
      const line = new Line(8);
      for (let w = 0; w < 8; w++) {
        if (w === 2) undoneWeek(line, w, ["x1"], ["a1"]);
        else if (w === 3) undoneWeek(line, w, ["y1"], ["b1"]);
        else if (w === 4) quietUndoWeek(line, w, ["z1"], ["c1"], kind);
        else if (w === 5) quietUndoWeek(line, w, ["u1"], ["d1"], kind);
        else line.fill(w, 10);
      }
      const r = run(line);
      expect(r.analysis.paths[0]?.undos.map((u) => u.kind)).toContain(kind);
      expect(r.analysis.paths[0]?.status).toBe("recovered");
    });

    it(`counts windows holding only a ${kind} toward forgetting early undos`, () => {
      const line = new Line(10);
      for (let w = 0; w < 10; w++) {
        if (w === 2) undoneWeek(line, w, ["x1"], ["a1"]);
        else if (w === 4) quietUndoWeek(line, w, ["z1"], ["c1"], kind);
        else if (w === 5) quietUndoWeek(line, w, ["u1"], ["d1"], kind);
        else if (w === 8) undoneWeek(line, w, ["y1"], ["b1"]);
        else line.fill(w, 10);
      }
      expect(ids(run(line))).toEqual([]);
    });
  }
});

describe("what may warn a path", () => {
  it("counts a repeated line once per copy", () => {
    const [path] = paths([
      touch("a", "alice", 1, [], ["x", "x", "x", "y"]),
      touch("b", "bob", 2, ["x"], []),
    ]);
    expect(path?.undos).toEqual([]);
  });

  it("never warns from undos in the baseline, or in a window with a gap", () => {
    const baseline = new Line(6);
    undoneWeek(baseline, 0, ["x1"], ["a1"]);
    undoneWeek(baseline, 1, ["y1"], ["b1"]);
    for (const w of [2, 3, 4, 5]) baseline.fill(w, 10);
    expect(ids(run(baseline))).toEqual([]);

    const gap = new Line(6);
    for (const w of [0, 1, 4, 5]) gap.fill(w, 10);
    undoneWeek(gap, 2, ["x1"], ["a1"]);
    undoneWeek(gap, 3, ["y1"], ["b1"]);
    expect(ids(run(gap))).toEqual(["rework:path:src/router.ts"]);
    for (const c of gap.changes)
      if ((c.id as string).match(/-w[23]-9$/)) delete c.edits;
    expect(ids(run(gap))).toEqual([]);
  });
});
