import { expect, test } from "bun:test";
import type { Evidence } from "./evidence.ts";
import {
  obligationProblems,
  reconcile,
  type ReconcileInput,
} from "./reconcile.ts";
import { selectEvidence } from "./select.ts";
import { HANDLER, workspace } from "./snapshot-fixture.ts";

/** A selection of the whole workspace, with passing evidence for every task. */
function complete(): ReconcileInput {
  const candidate = workspace();
  const selection = selectEvidence({
    base: workspace(),
    candidate,
    changes: [{ path: "packages/protocol/schema/messages.json" }],
  });
  const digests = Object.fromEntries(
    candidate.packages.map((p) => [p.name, `digest-${p.name}`]),
  );
  const evidence: Evidence[] = selection.required.map((key) => ({
    ...key,
    inputDigest: digests[key.package] ?? "",
    status: "passed",
    cases: 3,
    skipped: 0,
    ...(key.task === "replay"
      ? { covered: ["dispatcher.route-work-order"] }
      : {}),
  }));
  return {
    required: selection.required,
    selected: selection.required,
    evidence,
    digests,
    base: workspace(),
    candidate,
  };
}

const rules = (input: ReconcileInput) =>
  reconcile(input).map((f) => `${f.rule}`);

test("complete, current, passing evidence reconciles clean", () => {
  expect(reconcile(complete())).toEqual([]);
});

test("missing evidence fails while every other task passed", () => {
  const input = complete();
  input.evidence = input.evidence.filter(
    (e) => !(e.package === "@jig/app" && e.task === "build"),
  );
  expect(rules(input)).toEqual(["evidence-missing"]);
});

test("stale evidence fails: the digest is not the current one", () => {
  const input = complete();
  input.digests["@jig/hub"] = "digest-after-an-edit";
  const found = reconcile(input);
  expect(found.map((f) => f.rule)).toEqual([
    "evidence-stale",
    "evidence-stale",
    "evidence-stale",
  ]);
  expect(found.every((f) => f.problem.startsWith("@jig/hub#"))).toBe(true);
});

test("a skipped case and a zero-case run each fail", () => {
  const skipped = complete();
  const first = skipped.evidence.find((e) => e.task === "build");
  if (first) first.skipped = 1;
  expect(rules(skipped)).toEqual(["evidence-empty"]);
  const zero = complete();
  const replay = zero.evidence.find((e) => e.task === "replay");
  if (replay) replay.cases = 0;
  expect(rules(zero)).toEqual(["evidence-empty"]);
});

test("a failed status fails", () => {
  const input = complete();
  const one = input.evidence.find((e) => e.task === "typecheck");
  if (one) one.status = "failed";
  expect(rules(input)).toEqual(["evidence-failed"]);
});

test("a required task the runner did not select fails", () => {
  const input = complete();
  input.selected = input.selected.filter((k) => k.task !== "install-test");
  expect(rules(input)).toEqual(Array(5).fill("evidence-not-selected"));
});

test("a replay that skipped an obligation fails", () => {
  const input = complete();
  const replay = input.evidence.find((e) => e.task === "replay");
  if (replay) replay.covered = [];
  expect(rules(input)).toEqual(["obligation-not-replayed"]);
});

test("an unreadable evidence file fails", () => {
  const input = complete();
  input.unreadable = ["packages/app/.evidence/build.record"];
  expect(rules(input)).toEqual(["evidence-unreadable"]);
});

test("an obligation dropped with its handler moved fails with nothing else wrong", () => {
  const input = complete();
  input.candidate.map.obligations = [];
  input.candidate.files = input.candidate.files
    .filter((f) => f !== HANDLER)
    .concat("packages/dispatcher/src/handlers/route.ts");
  expect(rules(input)).toEqual(["obligation-removed"]);
});

test("an obligation left pointing at the moved handler fails", () => {
  const candidate = workspace();
  candidate.files = candidate.files
    .filter((f) => f !== HANDLER)
    .concat("packages/dispatcher/src/handlers/route.ts");
  expect(obligationProblems(workspace(), candidate).map((f) => f.rule)).toEqual(
    ["obligation-handler-missing"],
  );
});

test("a deleted handler fails; a justified retirement excuses it", () => {
  const candidate = workspace();
  candidate.files = candidate.files.filter((f) => f !== HANDLER);
  candidate.map.obligations = [];
  expect(obligationProblems(workspace(), candidate).map((f) => f.rule)).toEqual(
    ["obligation-removed"],
  );
  candidate.map.retirements = [
    {
      id: "dispatcher.route-work-order",
      reason: "the dispatcher no longer routes orders; the hub does",
    },
  ];
  expect(obligationProblems(workspace(), candidate)).toEqual([]);
  candidate.map.retirements = [
    { id: "dispatcher.route-work-order", reason: "no" },
  ];
  expect(obligationProblems(workspace(), candidate).map((f) => f.rule)).toEqual(
    ["obligation-removed"],
  );
});

test("a replacement under a new id and a new path excuses the removal", () => {
  const candidate = workspace();
  const moved = "packages/dispatcher/src/handlers/route.ts";
  candidate.files = candidate.files.filter((f) => f !== HANDLER).concat(moved);
  candidate.map.obligations = [
    {
      id: "dispatcher.route",
      handler: moved,
      package: "@jig/dispatcher",
      evidence: "replay",
      replaces: ["dispatcher.route-work-order"],
    },
  ];
  expect(obligationProblems(workspace(), candidate)).toEqual([]);
});

test("an obligation naming a task the package lacks, or the wrong package, fails", () => {
  const candidate = workspace();
  const [o] = candidate.map.obligations;
  if (o) o.package = "@jig/app";
  expect(obligationProblems(undefined, candidate).map((f) => f.rule)).toEqual([
    "obligation-package",
  ]);
  const other = workspace();
  const dispatcher = other.packages.find((p) => p.name === "@jig/dispatcher");
  if (dispatcher) dispatcher.tasks = ["build"];
  expect(obligationProblems(undefined, other).map((f) => f.rule)).toEqual([
    "obligation-evidence",
  ]);
});

test("an obligation whose evidence was weakened under the same id fails", () => {
  const candidate = workspace();
  const [o] = candidate.map.obligations;
  if (o) o.evidence = "build";
  expect(obligationProblems(workspace(), candidate).map((f) => f.rule)).toEqual(
    ["obligation-evidence-changed"],
  );
  // A retirement with a reason, or a replacement, excuses the change.
  candidate.map.retirements = [
    {
      id: "dispatcher.route-work-order",
      reason: "proved by the hub's replay now",
    },
  ];
  expect(obligationProblems(workspace(), candidate)).toEqual([]);
});

test("a task whose script was deleted is still owed and reported missing", () => {
  const candidate = workspace();
  const dispatcher = candidate.packages.find(
    (p) => p.name === "@jig/dispatcher",
  );
  if (dispatcher) dispatcher.tasks = ["typecheck", "build", "install-test"];
  const selection = selectEvidence({
    base: workspace(),
    candidate,
    changes: [{ path: "packages/dispatcher/package.json" }],
  });
  expect(selection.required.map((k) => `${k.package}#${k.task}`)).toContain(
    "@jig/dispatcher#replay",
  );
});

test("the reconciliation reports a broken release-line map", () => {
  const input = complete();
  input.candidate.map.lines.hub = {
    tagPrefix: "hub-v",
    packages: ["@jig/hub", "@jig/app", "@jig/dispatcher"],
  };
  expect(reconcile(input).map((f) => f.rule)).toContain("line-unassigned");
});
