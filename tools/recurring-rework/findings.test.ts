/**
 * Findings: the smallest scope, one finding per cause, one owner, repairs,
 * and a person's stop and resume. Nothing here acts on a finding.
 */
import { describe, expect, it } from "bun:test";
import { DEFAULT_PROTOCOL } from "./protocol.ts";
import { conflictAt, hot, Line, STOP } from "./scenarios.ts";
import { build, ids, run } from "./test-helpers.ts";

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
      "pending: 0 of 2 windows have started since the merge",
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
