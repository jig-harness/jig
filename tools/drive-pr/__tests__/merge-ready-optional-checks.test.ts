import { expect, test } from "bun:test";
import {
  type MergeFacts,
  readiness,
} from "../../../packages/harness/src/skills/drive-pr/lib/merge-ready.ts";
import { facts, RULES } from "./merge-ready-fixture.ts";

type Check = MergeFacts["checks"][number];
const check = (name: string, state: Check["state"] = "failure"): Check => ({
  name,
  app: "github-actions",
  required: false,
  state,
  startedAt: null,
});
const base = facts();

test.each([
  { name: "clean", mergeState: "CLEAN", checks: [], note: undefined },
  {
    name: "one",
    mergeState: "UNSTABLE",
    checks: [check("lint")],
    note: "1 check that isn't required failed: “lint”.",
  },
  {
    name: "several",
    mergeState: "UNSTABLE",
    checks: ["lint", "coverage", "docs"].map((name) => check(name)),
    note: "3 checks that aren't required failed: “lint”, “coverage”, “docs”.",
  },
  {
    name: "unreadable",
    mergeState: "UNSTABLE",
    checks: [],
    note: "1 check that isn't required failed: name unknown.",
  },
  {
    name: "running",
    mergeState: "UNSTABLE",
    checks: [check("lint", "pending")],
    note: undefined,
  },
  {
    name: "adversarial",
    mergeState: "UNSTABLE",
    checks: [
      check("\x00\x1b[31mRED\x1b[0m\u202eevil"),
      check("\u200B"),
      check("lint\u0085break"),
    ],
    note: "3 checks that aren't required failed: “?31mRED?0m?evil”, “lint?break”, name unknown.",
  },
])(
  "readiness wording with $name non-required failures",
  ({ mergeState, checks, note }) => {
    const row = readiness(
      { ...base, mergeState, checks: [...base.checks, ...checks] },
      RULES,
    );
    expect([row.place, row.lane]).toEqual(["ready", "merge-now"]);
    if (note) {
      expect(row.says).toContain(note);
      expect(row.says).not.toMatch(
        /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Zl}\p{Zp}]/u,
      );
    } else {
      expect(row.says).not.toContain("required failed");
    }
  },
);

test("a failure of a required check stays outside the ready lane", () => {
  const checks = [
    ...base.checks.filter(({ required }) => !required),
    { ...check("test"), required: true },
  ];
  const row = readiness({ ...base, mergeState: "UNSTABLE", checks }, RULES);
  expect(row.place).not.toBe("ready");
  expect(row.says).not.toContain("required failed");
});
