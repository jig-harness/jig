/**
 * Findings: the smallest scope, one finding per cause, one owner, repairs,
 * and a person's stop and resume. Nothing here acts on a finding.
 */
import { describe, expect, it } from "bun:test";
import { DEFAULT_PROTOCOL } from "./protocol.ts";
import { isoFromMs } from "../../plugin/shared/time.ts";
import { HOUR } from "./measures.ts";
import { report } from "./report.ts";
import { conflictAt, edit, hot, Line, PATH, STOP } from "./scenarios.ts";
import {
  build,
  ids,
  parsed,
  run,
  touchWeek,
  track,
  undoneWeek,
} from "./test-helpers.ts";

describe("the smallest scope", () => {
  it("names the scope that warned, and finds nothing line-wide beside it", () => {
    const r = run(build("sustained"));
    expect(r.analysis.findings).toHaveLength(1);
    expect(r.analysis.findings[0]).toMatchObject({
      scopes: ["api"],
      owner: "alice",
    });
    expect(r.analysis.line?.every((t) => t.status === "none")).toBe(true);
  });

  it("finds a line-wide problem no scope shows alone, owned by the decision owner", () => {
    const line = new Line(4);
    for (let s = 0; s < 6; s++)
      for (let w = 0; w < 4; w++)
        line.fill(
          w,
          3,
          w < 2 ? hot(s === 0 && w === 0 ? 1 : 0, "") : hot(2, ""),
          `scope${s}`,
        );
    const r = run(line);
    // Each scope has three changes a window: too few to judge alone.
    for (const tracks of Object.values(r.analysis.scopes))
      expect(tracks.every((t) => t.status === "none")).toBe(true);
    expect(r.analysis.findings).toHaveLength(1);
    expect(r.analysis.findings[0]).toMatchObject({
      id: "rework:line",
      owner: DEFAULT_PROTOCOL.decisionOwner,
    });
    expect(r.analysis.findings[0]?.scopes).toHaveLength(6);
  });

  it("judges the line without the scope that warned", () => {
    const line = new Line(4);
    for (let w = 0; w < 4; w++) {
      line.fill(w, 10, w < 2 ? hot(0, "") : hot(6, ""), "api");
      line.fill(w, 10, undefined, "web");
    }
    const r = run(line);
    expect(r.analysis.findings.map((f) => f.scopes)).toEqual([["api"]]);
    expect(r.analysis.line?.[0]?.windows.map((w) => w.tally.den)).toEqual([
      10, 10,
    ]);
  });
});

describe("one finding per cause", () => {
  it("joins two scopes with the same recorded cause into one finding", () => {
    const line = new Line(4);
    line.owners.web = "bob";
    for (const scope of ["api", "web"])
      for (let w = 0; w < 4; w++)
        line.fill(w, 10, w < 2 ? hot(0) : hot(6), scope);
    const r = run(line);
    expect(ids(r)).toEqual(["rework:cause:shared-counter"]);
    expect(r.analysis.findings[0]).toMatchObject({
      scopes: ["api", "web"],
      owner: DEFAULT_PROTOCOL.decisionOwner,
    });
  });

  it("names no cause when no one cause is behind half the conflicts", () => {
    const causes = ["a", "a", "b", "b", "c", "c"];
    const line = new Line(4);
    for (let w = 0; w < 4; w++)
      line.fill(w, 10, (c, s, j) => {
        if (w < 2 ? j < 1 : j < 6)
          conflictAt(6, w < 2 ? "rebase" : causes[j])(c, s, j);
      });
    expect(ids(run(line))).toEqual(["rework:scope:api"]);
  });

  it("names the kind: rework, or backlog when only waiting measures warned", () => {
    expect(ids(run(build("sustained")))[0]).toStartWith("rework:");
    expect(ids(run(build("backlog")))).toEqual(["backlog:scope:api"]);
  });
});

describe("repairs", () => {
  it("leaves a linked repair out of the measures and lists it for rechecking", () => {
    const r = run(build("repair"));
    expect(r.matched).toEqual(["api-repair"]);
    const f = r.analysis.findings[0];
    expect(f?.repairs[0]?.recheck).toBe(
      "pending: 0 of 2 windows since the merge could be judged (0 started)",
    );
    // Counted, the repair's five rounds and its intervention would show in the last window.
    const lastWindow = r.analysis.scopes.api
      ?.find((t) => t.measure === "late-rounds")
      ?.windows.at(-1);
    expect(lastWindow?.tally).toMatchObject({ over: 0, den: 10 });
  });

  it("counts a claim that matches no finding as ordinary work, and says so", () => {
    const line = build("repair");
    for (const c of line.changes)
      if (c.repairs) c.repairs = "rework:cause:no-such-cause";
    const r = run(line);
    expect(r.matched).toEqual([]);
    expect(r.unmatched).toEqual([
      {
        change: "api-repair",
        claims: "rework:cause:no-such-cause",
        why: "no such finding was raised",
      },
    ]);
    const lastWindow = r.analysis.scopes.api
      ?.find((t) => t.measure === "late-rounds")
      ?.windows.at(-1);
    expect(lastWindow?.tally).toMatchObject({ over: 1, den: 11 });
  });

  it("counts a repair started before the finding was raised as ordinary work", () => {
    const line = build("repair");
    line.fill(1, 1, (c) => {
      c.id = "early";
      c.repairs = STOP;
    });
    const r = run(line);
    expect(r.unmatched.map((u) => u.change)).toEqual(["early"]);
    expect(r.unmatched[0]?.why).toBe(
      "the finding was raised after the change started",
    );
  });
});

describe("stop and resume", () => {
  it("shows a person's stop, and on recovery says a person may resume", () => {
    const f = run(build("recovery")).analysis.findings[0];
    expect(f).toMatchObject({ state: "recovered", stopInForce: true });
    expect(f?.acts).toHaveLength(1);
  });

  it("clears the stop once a person resumes", () => {
    const line = build("recovery");
    line.decisions.push({
      finding: STOP,
      act: "resume",
      at: "2026-03-29T00:00:00Z",
      by: "alice",
      reason: "the counter moved",
    });
    expect(run(line).analysis.findings[0]).toMatchObject({
      stopInForce: false,
    });
    expect(run(line).analysis.findings[0]?.acts.map((a) => a.act)).toEqual([
      "stop",
      "resume",
    ]);
  });

  it("reports an act that names a finding the replay did not raise", () => {
    const line = build("spike");
    line.decisions.push({
      finding: "rework:scope:ghost",
      act: "stop",
      at: "2026-03-20T00:00:00Z",
      by: "alice",
      reason: "x",
    });
    expect(run(line).unmatchedActs).toHaveLength(1);
  });

  it("previews a pause without pausing: only new pickups wait, the linked repair continues", () => {
    const { pause } = run(build("repair")).analysis.findings[0] ?? {
      pause: [],
    };
    const effect = Object.fromEntries(pause.map((x) => [x.id, x.effect]));
    expect(effect).toEqual({
      "#201": "would wait",
      "#202": "continues",
      "PR 77": "continues",
      "PR 78": "continues",
      "PR 79": "continues",
      "PR 80": "continues",
    });
  });
});

describe("origins follow the measure that warned", () => {
  it("does not take an opposed path as the origin of a backlog", () => {
    const line = build("backlog");
    // The same scope also has opposing edits, in two other windows.
    for (const [week, old, now] of [
      [2, ["x1"], ["a1"]],
      [3, ["y1"], ["b1"]],
    ] as const)
      for (const c of line.changes.filter((x) => x.id === `api-w${week}-0`)) {
        edit(PATH, [...old], [...now])(c, Date.parse(c.started as string), 0);
      }
    for (const c of line.changes.filter((x) => x.id === "api-w3-3"))
      edit(PATH, ["b1"], ["y1"])(c, Date.parse(c.started as string), 3);
    for (const c of line.changes.filter((x) => x.id === "api-w2-3"))
      edit(PATH, ["a1"], ["x1"])(c, Date.parse(c.started as string), 3);
    expect(ids(run(line))).toEqual([
      "backlog:scope:api",
      "rework:path:src/router.ts",
    ]);
  });

  it("takes a conflict cause for a backlog from conflicts that arrived while waiting", () => {
    const line = new Line(6);
    line.fill(0, 10);
    line.fill(1, 10);
    for (let w = 2; w < 6; w++)
      line.fill(w, 10, (c, s, j) => {
        c.first_answer_at = isoFromMs(s + 40 * HOUR);
        c.ended = isoFromMs(s + 50 * HOUR);
        if (j < 5) conflictAt(20, "slow-review")(c, s, j);
      });
    expect(ids(run(line))).toEqual(["backlog:cause:slow-review"]);
  });

  it("takes no cause from conflicts when no conflict measure warned", () => {
    const line = new Line(6);
    line.fill(0, 10, hot(1, "rebase"));
    line.fill(1, 10, hot(1, "rebase"));
    for (let w = 2; w < 6; w++)
      line.fill(w, 10, (c, s, j) => {
        c.rounds = 5;
        hot(1, "shared-counter")(c, s, j);
      });
    const r = run(line);
    expect(track(r, "api", "conflict").status).toBe("none");
    expect(ids(r)).toEqual(["rework:scope:api"]);
  });

  it("reads the cause from the conflicts of the measure's own phase", () => {
    // Every window has many conflicts while waiting (cause "b"), as the baseline does: they do not warn.
    // Only the conflicts while being worked grow, and they carry cause "a".
    const line = new Line(6);
    for (let w = 0; w < 6; w++)
      line.fill(w, 10, (c, s, j) => {
        c.first_answer_at = isoFromMs(s + 40 * HOUR);
        c.ended = isoFromMs(s + 50 * HOUR);
        const working = j < (w < 2 ? 1 : 5);
        c.conflicts = [
          ...(working
            ? [{ at: isoFromMs(s + HOUR), cause: w < 2 ? "rebase" : "a" }]
            : []),
          ...(j < 8 ? [{ at: isoFromMs(s + 20 * HOUR), cause: "b" }] : []),
        ];
      });
    const r = run(line);
    expect(track(r, "api", "conflict-waiting").status).toBe("none");
    expect(ids(r)).toEqual(["rework:cause:a"]);
  });
});

describe("rechecking a repair", () => {
  /** A warning in weeks 2 and 3, a repair merged in week 4, and `after` in the weeks after it. */
  function repaired(after: "missing" | "clear"): Line {
    const line = new Line(7);
    line.fill(0, 10, hot(1, "rebase"));
    line.fill(1, 10, hot(1, "rebase"));
    line.fill(2, 10, hot(5));
    line.fill(3, 10, hot(5));
    line.fill(4, 10);
    line.fill(4, 1, (c) => {
      c.id = "api-repair";
      c.repairs = STOP;
    });
    for (const w of [5, 6])
      line.fill(w, 10, (c) => {
        if (after === "missing") delete c.conflicts;
      });
    return line;
  }

  it("stays pending, and says why, while the windows after the merge cannot be judged", () => {
    const f = run(repaired("missing")).analysis.findings[0];
    expect(f?.state).toBe("warning");
    expect(f?.repairs[0]?.recheck).toBe(
      "pending: 0 of 2 windows since the merge could be judged (2 started; the others were unavailable, sparse or had no edits collected)",
    );
  });

  it("concludes from windows that could be judged", () => {
    const f = run(repaired("clear")).analysis.findings[0];
    expect(f?.state).toBe("recovered");
    expect(f?.repairs[0]?.recheck).toBe("rechecked: the finding has recovered");
  });
});

describe("a repair whose finding disappears", () => {
  it("stays left out of the measures and says so, never ordinary work", () => {
    const line = new Line(5);
    line.fill(0, 10, hot(1, "rebase"));
    line.fill(1, 10, hot(1, "rebase"));
    for (const w of [2, 3]) {
      line.fill(w, 10, hot(5));
      // Unmatched claims: clean changes that dilute the window once they count.
      line.fill(w, 10, (c, _s, j) => {
        c.id = `bogus-${w}-${j}`;
        c.repairs = "rework:cause:none";
      });
    }
    line.fill(4, 1, (c) => {
      c.id = "api-repair";
      c.repairs = STOP;
    });
    const r = run(line);
    expect(r.matched).toEqual(["api-repair"]);
    expect(r.analysis.findings).toEqual([]);
    expect(r.orphaned).toEqual([{ change: "api-repair", claims: STOP }]);
    expect(r.unmatched.map((u) => u.change)).not.toContain("api-repair");
    const text = report(parsed(line), DEFAULT_PROTOCOL, r, {
      kind: "demonstration",
      label: "x",
    });
    expect(text).toContain("the change stays left out of the measures");
    expect(text).not.toContain("Repair claim api-repair names");
  });
});

describe("what the report says of a finding", () => {
  const text = (line: Line) => {
    const r = run(line);
    return report(parsed(line), DEFAULT_PROTOCOL, r, {
      kind: "demonstration",
      label: "x",
    });
  };

  it("names the scope of each component and prints a shared clearing rule once", () => {
    const line = new Line(4);
    line.owners.web = "bob";
    for (const scope of ["api", "web"])
      for (let w = 0; w < 4; w++)
        line.fill(w, 10, w < 2 ? hot(0) : hot(6), scope);
    const out = text(line);
    expect(out).toContain("api: conflict while being worked: warning");
    expect(out).toContain("web: conflict while being worked: warning");
    expect(out).toContain(
      "all 2 warning components must clear, each by 2 consecutive windows",
    );
    expect(out.split("2 consecutive windows, each fully observed").length).toBe(
      2,
    );
    expect(out).not.toContain("; or ");
  });

  it("says that no narrower scope warned alone for a line-wide finding", () => {
    const line = new Line(4);
    for (let s = 0; s < 6; s++)
      for (let w = 0; w < 4; w++)
        line.fill(w, 3, w < 2 ? hot(0, "") : hot(2, ""), `scope${s}`);
    expect(run(line).analysis.findings[0]?.lineWide).toBe(true);
    expect(text(line)).toContain("No narrower scope warned alone");
    expect(run(build("sustained")).analysis.findings[0]?.lineWide).toBe(false);
    expect(text(build("sustained"))).not.toContain("No narrower scope");
  });

  it("counts a finding's returns", () => {
    const line = new Line(8);
    line.fill(0, 10, hot(1, "rebase"));
    line.fill(1, 10, hot(1, "rebase"));
    for (const [i, n] of [5, 5, 1, 1, 5, 5].entries())
      line.fill(2 + i, 10, hot(n));
    const out = text(line);
    expect(run(line).analysis.findings[0]?.returns).toBe(1);
    expect(out).toContain("It has returned 1 time after recovering.");
  });
});

describe("kinds and origins", () => {
  it("splits a scope that warns on both kinds into a rework and a backlog finding", () => {
    const line = new Line(6);
    line.fill(0, 10);
    line.fill(1, 10);
    for (let w = 2; w < 6; w++)
      line.fill(w, 10, (c, s, j) => {
        c.first_answer_at = isoFromMs(s + 40 * HOUR);
        c.ended = isoFromMs(s + 50 * HOUR);
        c.conflicts =
          j < 5
            ? [
                { at: isoFromMs(s + HOUR), cause: "a" },
                { at: isoFromMs(s + 20 * HOUR), cause: "b" },
              ]
            : [];
      });
    const r = run(line);
    expect(ids(r)).toEqual(["backlog:cause:b", "rework:cause:a"]);
    expect(
      r.analysis.findings.map((f) => f.components.map((c) => c.label)),
    ).toEqual([
      ["conflict while waiting for a person", "slow first answer"],
      ["conflict while being worked"],
    ]);
  });

  /** Weeks 2 and 3 undo each other at PATH; the path recovers by weeks 4 and 5; conflicts warn in weeks `hotWeeks`. */
  function lineWith(
    weeks: number,
    hotWeeks: number[],
    undoWith?: (n: number) => ReturnType<typeof hot>,
  ): Line {
    const line = new Line(weeks);
    for (let w = 0; w < weeks; w++) {
      const conflicts =
        w < 2 ? hot(1, "rebase") : hotWeeks.includes(w) ? hot(5) : undefined;
      if (w === 2 || w === 3)
        undoneWeek(
          line,
          w,
          [`x${w}`],
          [`a${w}`],
          undoWith ? undoWith(w) : conflicts,
        );
      else if (w === 4 || w === 5) touchWeek(line, w, [`t${w}`]);
      else line.fill(w, 10, conflicts);
    }
    return line;
  }

  it("takes an opposed path as the origin when it warned over the same windows", () => {
    expect(ids(run(lineWith(6, [2, 3])))).toEqual([
      "rework:path:src/router.ts",
    ]);
  });

  it("ignores an opposed path that recovered long before the measure warned", () => {
    const r = run(lineWith(10, [7, 8, 9]));
    expect(ids(r)).toEqual([
      "rework:cause:shared-counter",
      "rework:path:src/router.ts",
    ]);
    expect(r.analysis.findings[1]?.state).toBe("recovered");
  });
});
