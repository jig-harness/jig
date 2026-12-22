/** plan.json: the strict parser. */

import { describe, expect, it } from "bun:test";
import {
  PlanError,
  parsePlan,
} from "../../../../packages/harness/src/skills/plan-epic/lib/plan.ts";
import { plan } from "./fixtures.ts";

describe("parsePlan", () => {
  it("rejects nested typos before they disappear from the approved plan", () => {
    const cases = [
      {
        edges: [
          {
            from: "ENG-2",
            to: "ENG-3",
            kind: "dependency",
            reason: "r",
            typo: true,
          },
        ],
      },
      { lanes: [{ name: "l", issues: ["ENG-2"], typo: true }] },
      { closures: [{ issue: "ENG-2", as: "done", reason: "r", typo: true }] },
      {
        priorityOverrides: [
          { issue: "ENG-2", priority: 2, reason: "r", typo: true },
        ],
      },
      { batches: [{ issues: ["ENG-2", "ENG-3"], reason: "r", typo: true }] },
    ];
    for (const over of cases)
      expect(() => parsePlan({ ...plan(), ...over })).toThrow(
        /unknown key "typo"/,
      );
  });

  it("rejects unknown keys, bad identifiers and an unnamed duplicate", () => {
    expect(() => parsePlan({ ...plan(), extra: 1 })).toThrow(PlanError);
    expect(() =>
      parsePlan({
        ...plan(),
        edges: [
          { from: "eng-1", to: "ENG-2", kind: "dependency", reason: "r" },
        ],
      }),
    ).toThrow(/not an issue identifier/);
    expect(() =>
      parsePlan({
        ...plan(),
        closures: [{ issue: "ENG-2", as: "duplicate", reason: "r" }],
      }),
    ).toThrow(/duplicateOf/);
    expect(() =>
      parsePlan({
        ...plan(),
        closures: [
          { issue: "ENG-2", as: "done", duplicateOf: "ENG-3", reason: "r" },
        ],
      }),
    ).toThrow(/only a duplicate closure/);
    expect(() =>
      parsePlan({ ...plan(), batches: [{ issues: ["ENG-2"], reason: "r" }] }),
    ).toThrow(/at least two/);
    // Same issue twice satisfies the raw length check but names only ONE
    // distinct issue — the arity floor must count distinct issues, and a
    // repeat has no legitimate reading regardless of count.
    expect(() =>
      parsePlan({
        ...plan(),
        batches: [{ issues: ["ENG-2", "ENG-2"], reason: "r" }],
      }),
    ).toThrow(/duplicate issue/);
    expect(() =>
      parsePlan({ ...plan(), lanes: [{ name: "scripts/**", issues: [] }] }),
    ).toThrow(/rendered in bold/);
    // A newline embedded in a rendered-prose field must not slip through —
    // it can inject a fake Markdown heading or table row into the section
    // renderPlan/formatChangeset later produce.
    expect(() =>
      parsePlan({ ...plan(), intent: "A before B\n## Injected heading" }),
    ).toThrow(/must not contain a newline/);
    // Same injection risk via conflictFiles — renderPlan joins these paths
    // directly into a merge-only blocker line, so an embedded newline can
    // inject a heading that pushes the stamp out of sectionBounds.
    expect(() =>
      parsePlan({
        ...plan(),
        edges: [
          {
            from: "ENG-2",
            to: "ENG-3",
            kind: "conflict",
            reason: "same file",
            conflictSurfaceKinds: ["repository-files"],
            conflictFiles: ["src/a.ts\n## Later"],
          },
        ],
      }),
    ).toThrow(/expected distinct non-empty single-line paths/);
  });

  it("round-trips a valid plan", () => {
    const p = plan({
      epicPriority: 2,
      edges: [
        { from: "ENG-2", to: "ENG-3", kind: "conflict", reason: "same file" },
      ],
    });
    expect(parsePlan(JSON.parse(JSON.stringify(p)))).toEqual(p);
  });

  it("accepts issue keys of every tracker and refuses anything else", () => {
    const edges = (from: string, to: string) => [
      { from, to, kind: "dependency", reason: "r" },
    ];
    expect(
      parsePlan({ ...plan(), epic: "#1", edges: edges("#12", "#13") }).edges,
    ).toHaveLength(1);
    expect(
      parsePlan({ ...plan(), edges: edges("ENG-12", "OPS2-3") }).edges,
    ).toHaveLength(1);
    expect(
      parsePlan({ ...plan(), edges: edges("ENG-12", "#13") }).edges,
    ).toHaveLength(1);
    for (const bad of [
      "12",
      "#0",
      "#012",
      "# 12",
      "eng-12",
      "ENG-",
      "ENG-1a",
      "owner/repo#12",
      "",
    ]) {
      expect(() =>
        parsePlan({ ...plan(), edges: edges(bad, "ENG-2") }),
      ).toThrow(PlanError);
    }
    expect(() => parsePlan({ ...plan(), epic: "12" })).toThrow(
      /not an issue identifier/,
    );
  });

  it("requires a non-empty single-line reason, and every closure to name an issue", () => {
    expect(() =>
      parsePlan({
        ...plan(),
        edges: [
          { from: "ENG-2", to: "ENG-3", kind: "dependency", reason: "  " },
        ],
      }),
    ).toThrow(/non-empty string/);
    expect(() =>
      parsePlan({ ...plan(), closures: [{ as: "done", reason: "r" }] }),
    ).toThrow(/closures\[0\]\.issue/);
  });

  it("refuses a priority outside 1 to 4, and a conflict surface on a dependency edge", () => {
    expect(() => parsePlan({ ...plan(), epicPriority: 0 })).toThrow(/1–4/);
    expect(() =>
      parsePlan({
        ...plan(),
        priorityOverrides: [{ issue: "ENG-2", priority: 5, reason: "r" }],
      }),
    ).toThrow(/1–4/);
    expect(() =>
      parsePlan({
        ...plan(),
        edges: [
          {
            from: "ENG-2",
            to: "ENG-3",
            kind: "dependency",
            reason: "r",
            conflictFiles: ["a.ts"],
          },
        ],
      }),
    ).toThrow(/only on conflict edges/);
  });
});
