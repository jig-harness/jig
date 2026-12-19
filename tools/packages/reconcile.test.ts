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
      ? {
          covered: ["dispatcher.route-work-order"],
          reached: { "dispatcher.route-work-order": [HANDLER] },
        }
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

test("task findings carry their package and task as structured identity", () => {
  const missing = complete();
  missing.evidence = missing.evidence.filter(
    (e) => !(e.package === "@jig/app" && e.task === "build"),
  );
  const task = reconcile(missing).find((f) => f.rule === "evidence-missing");
  expect(task).toMatchObject({
    rule: "evidence-missing",
    package: "@jig/app",
    task: "build",
  });
  const line = complete();
  line.candidate.map.lines.hub = {
    tagPrefix: "hub-v",
    packages: ["@jig/hub", "@jig/app", "@jig/dispatcher"],
  };
  const mapped = reconcile(line).find((f) => f.rule === "line-unassigned");
  expect(mapped).toBeDefined();
  expect(mapped && "package" in mapped).toBe(false);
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
  expect(rules(input)).toEqual([
    "obligation-removed",
    "handler-without-obligation",
  ]);
});

test("an obligation left pointing at the moved handler fails", () => {
  const candidate = workspace();
  candidate.files = candidate.files
    .filter((f) => f !== HANDLER)
    .concat("packages/dispatcher/src/handlers/route.ts");
  expect(obligationProblems(workspace(), candidate).map((f) => f.rule)).toEqual(
    ["handler-without-obligation", "obligation-handler-missing"],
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
    ["obligation-removed", "retirement-unjustified"],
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
    ["obligation-evidence-changed", "handler-evidence"],
  );
  // A retirement does not excuse an obligation that is still kept.
  candidate.map.retirements = [
    {
      id: "dispatcher.route-work-order",
      reason: "proved by the hub's replay now",
    },
  ];
  expect(obligationProblems(workspace(), candidate).map((f) => f.rule)).toEqual(
    ["obligation-live-and-retired", "handler-evidence"],
  );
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

const edited = (edit: (candidate: ReconcileInput["candidate"]) => void) => {
  const candidate = workspace();
  edit(candidate);
  return obligationProblems(workspace(), candidate).map((f) => f.rule);
};

test("a retirement with a thin reason excuses nothing, wherever it is used", () => {
  const rules = edited((c) => {
    c.map.retirements = [{ id: "dispatcher.route-work-order", reason: "no" }];
    c.map.obligations = [];
  });
  expect(rules).toContain("obligation-removed");
  expect(rules).toContain("retirement-unjustified");
  // A kept obligation with a thin retirement is not skipped by it either.
  const kept = edited((c) => {
    c.map.retirements = [{ id: "dispatcher.route-work-order", reason: "no" }];
    c.files = c.files.filter((f) => f !== HANDLER);
  });
  expect(kept).toContain("obligation-handler-missing");
  expect(kept).toContain("obligation-live-and-retired");
});

test("an id that is both live and retired fails, however good the reason", () => {
  expect(
    edited((c) => {
      c.map.retirements = [
        {
          id: "dispatcher.route-work-order",
          reason: "the proof moved to the hub's replay",
        },
      ];
    }),
  ).toEqual(["obligation-live-and-retired"]);
});

test("an obligation that replaces itself fails", () => {
  expect(
    edited((c) => {
      const [o] = c.map.obligations;
      if (o) o.replaces = [o.id];
    }),
  ).toEqual(["obligation-replaces-self"]);
});

test("a replacement with a weaker evidence task fails unless the old id is retired with a reason", () => {
  const weaker = (c: ReconcileInput["candidate"]) => {
    c.map.obligations = [
      {
        id: "dispatcher.route-work-order-v2",
        handler: HANDLER,
        package: "@jig/dispatcher",
        evidence: "build",
        replaces: ["dispatcher.route-work-order"],
      },
    ];
  };
  expect(edited(weaker)).toEqual([
    "obligation-replacement-weaker",
    "handler-evidence",
  ]);
  expect(
    edited((c) => {
      weaker(c);
      c.map.retirements = [
        {
          id: "dispatcher.route-work-order",
          reason: "the replay is covered by the build's golden output",
        },
      ];
    }),
  ).toEqual(["handler-evidence"]);
});

test("a handler file with no obligation fails", () => {
  expect(
    edited((c) => {
      c.files.push("packages/dispatcher/src/handlers/other.ts");
      c.files.push("packages/dispatcher/src/handlers/other.test.ts");
    }),
  ).toEqual(["handler-without-obligation"]);
});

test("a replay that does not import the handler fails", () => {
  const input = complete();
  const replay = input.evidence.find((e) => e.task === "replay");
  if (replay)
    replay.reached = {
      "dispatcher.route-work-order": ["packages/dispatcher/replay/x.test.ts"],
    };
  expect(rules(input)).toEqual(["obligation-handler-not-reached"]);
});

test("a build whose recorded output is not what dist/ holds fails", () => {
  const input = complete();
  for (const e of input.evidence)
    if (e.task === "build") e.outputDigest = `out-${e.package}`;
  input.outputDigests = Object.fromEntries(
    input.candidate.packages.map((p) => [p.name, `out-${p.name}`]),
  );
  expect(rules(input)).toEqual([]);
  input.outputDigests["@jig/app"] = "tampered";
  expect(rules(input)).toEqual(["build-output-changed"]);
  input.outputDigests["@jig/app"] = undefined;
  expect(rules(input)).toEqual(["build-output-changed"]);
});

test("a handler is proved by a replay, not by a typecheck", () => {
  expect(
    edited((c) => {
      const [o] = c.map.obligations;
      if (o) o.evidence = "typecheck";
    }),
  ).toContain("handler-evidence");
});

test("every script extension counts as a handler; a test file does not", () => {
  for (const ext of ["tsx", "mts", "cts", "js", "jsx", "mjs"])
    expect(
      edited((c) => c.files.push(`packages/dispatcher/src/handlers/x.${ext}`)),
    ).toEqual(["handler-without-obligation"]);
  expect(
    edited((c) => c.files.push("packages/dispatcher/src/handlers/x.test.tsx")),
  ).toEqual([]);
});

test("an obligation that replaces one still kept fails", () => {
  const candidate = workspace();
  candidate.map.obligations = [
    ...candidate.map.obligations,
    {
      id: "dispatcher.route-work-order-v2",
      handler: HANDLER,
      package: "@jig/dispatcher",
      evidence: "replay",
      replaces: ["dispatcher.route-work-order"],
    },
  ];
  expect(obligationProblems(workspace(), candidate).map((f) => f.rule)).toEqual(
    ["obligation-replaces-live"],
  );
});
