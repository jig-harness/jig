import { beforeAll, expect, test } from "bun:test";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import * as storage from "../../packages/hub/src/storage/index.ts";
import { archiveProblems } from "./hub-replay/archive.ts";
import {
  distinctCases,
  loadReplayCases,
  type ReplayCase,
} from "./hub-replay/cases.ts";
import { compareStep, expectedOf } from "./hub-replay/compare.ts";
import { contractSubject } from "./hub-replay/contract-subject.ts";
import {
  contractFaults,
  STORAGE_FAULTS,
  storageFaults,
} from "./hub-replay/faults.ts";
import { type GateReport, runGate, unexercised } from "./hub-replay/gate.ts";
import { mutatedText, MutationError } from "./hub-replay/mutated-storage.ts";
import { formatReport } from "./hub-replay/report.ts";
import { reproduce } from "./hub-replay/reproduce.ts";
import { storageSubject } from "./hub-replay/storage-subject.ts";
import { replayCase, type ReplaySubject } from "./hub-replay/subject.ts";

const root = new URL("../..", import.meta.url).pathname;
let cases: ReplayCase[];
let report: GateReport;
const clone = <T>(value: T): T => structuredClone(value);

beforeAll(async () => {
  cases = await loadReplayCases(root);
  report = await runGate({ root });
}, 60_000);

const caseNamed = (name: string) => {
  const found = cases.find((c) => c.name === name);
  if (!found) throw new Error(`No case ${name}`);
  return clone(found);
};

test("the joined gate passes on the tree", () => {
  const failures = report.stages.flatMap((s) => s.failures);
  expect(failures).toEqual([]);
  expect(report.ok).toBe(true);
});

test("the default gate runs every stage in order", () => {
  expect(report.stages.map((s) => s.name)).toEqual([
    "cases",
    "evidence",
    "contract-cases",
    "contract-replay",
    "storage-replay",
    "host-revocation",
    "faults",
    "archive",
  ]);
});

test("invalid or empty gate stage selections are refused", async () => {
  await expect(runGate({ root, stages: [] })).rejects.toThrow(
    "no stage to run",
  );
  await expect(
    runGate({ root, stages: ["evidence"], skip: ["evidence"] }),
  ).rejects.toThrow("no stage to run");
  await expect(
    runGate({
      root,
      skip: [
        "cases",
        "evidence",
        "contract-cases",
        "contract-replay",
        "storage-replay",
        "host-revocation",
        "faults",
        "archive",
      ],
    }),
  ).rejects.toThrow("no stage to run");
  await expect(runGate({ root, stages: ["archiv" as never] })).rejects.toThrow(
    "Unknown gate stage in stages: archiv",
  );
  await expect(runGate({ root, skip: ["archiv" as never] })).rejects.toThrow(
    "Unknown gate stage in skip: archiv",
  );
  await expect(
    runGate({
      root,
      cases,
      stages: ["archive"],
      replayed: report.runs,
      faults: report.faults,
    }),
  ).rejects.toThrow("requires cases before archive");
  await expect(runGate({ root, skip: ["cases"] })).rejects.toThrow(
    "requires cases before",
  );
  await expect(
    runGate({ root, cases, stages: ["cases", "archive"] }),
  ).rejects.toThrow("requires replay stages or precomputed replayed runs");
  await expect(
    runGate({
      root,
      cases,
      stages: ["cases", "archive"],
      replayed: report.runs,
    }),
  ).rejects.toThrow("requires the faults stage or precomputed faults");
});

test("each model fault is caught by the model and a broken storage guard, each restore fault by storage and each stand-in fault by the contract replay", () => {
  const caught = report.faults
    .map((f) => `${f.fault}/${f.layer}/${f.caught}`)
    .sort();
  const faults = [
    "anyGrant",
    "bareReadSettles",
    "regrantOnRecover",
    "rivalAfterExpiry",
  ];
  expect(caught).toEqual(
    [
      ...faults.flatMap((f) => [`${f}/model/true`, `${f}/storage/true`]),
      "grant/contract/true",
      "refusal/contract/true",
      "restoreForgetsReservations/storage/true",
      "restoreHoldsNothing/storage/true",
    ].sort(),
  );
});

test("a storage fault is caught only at the model's own case, step and facet", () => {
  for (const f of report.faults.filter((x) => x.layer === "storage")) {
    expect(f.difference?.case).toBe(f.case);
    expect(f.difference?.step).toBe(f.expected.step);
    expect(f.expected.facets).toContain(f.difference?.facet as never);
  }
});

test("a stale grant, a rival claim, a lost reply and a bare read replay in full against storage", async () => {
  const subject = storageSubject(storage);
  for (const name of [
    "widened_grant_live_lease",
    "rival_after_lease_expiry",
    "lost_reply_crash_recover",
    "uncertain_bare_read",
  ]) {
    const run = await replayCase(subject, caseNamed(name));
    expect(run.problems).toEqual([]);
    expect(run.steps.flatMap((s) => s.differences)).toEqual([]);
    expect(run.status).toBe("full");
  }
});

test("both restore cases replay in full, and the stand-in itself refuses the consume", async () => {
  for (const name of ["quarantine", "premature_restore_open"]) {
    const stored = await replayCase(storageSubject(storage), caseNamed(name));
    expect(stored.problems).toEqual([]);
    expect(stored.status).toBe("full");
    expect(stored.steps.flatMap((s) => s.unobserved)).toEqual([]);
    expect(stored.steps.flatMap((s) => s.differences)).toEqual([]);
    const held = stored.steps.map((s) => s.observed.state?.quarantine);
    expect(new Set(held)).toEqual(new Set([false, true]));
    const contract = await replayCase(
      contractSubject(root)([]),
      caseNamed(name),
    );
    expect(contract.problems).toEqual([]);
    expect(contract.status).toBe("full");
    // What the replay wrote for the stand-in is never shown as its answer.
    for (const step of contract.steps)
      expect(step.unobserved.length > 0).toBe(
        step.op !== "work.claim" && step.op !== "effect.consume",
      );
    if (name === "quarantine")
      expect(contract.steps[3]?.observed.decision).toEqual({
        kind: "refused",
        code: "quarantine-active",
      });
  }
});

test("a withheld receipt is required, recorded as a boundary and stops the case", async () => {
  const run = await replayCase(
    storageSubject(storage),
    caseNamed("interleave_revoke_after_consume"),
  );
  expect(run.status).toBe("boundary");
  expect(run.boundary?.name).toBe("receipt withheld");
  expect(run.steps.at(-1)?.observed.decision).toEqual({
    kind: "withheld",
    code: "grant-stale",
  });
});

test("every answered storage and contract operation is exercised by a replayed step", async () => {
  const live = cases.filter((c) => c.fault === "none");
  for (const subject of [storageSubject(storage), contractSubject(root)([])]) {
    const runs = [];
    for (const c of live) runs.push(await replayCase(subject, clone(c)));
    expect(unexercised(subject, runs)).toEqual([]);
  }
});

function differsOn(name: string, edit: (c: ReplayCase) => void) {
  const c = caseNamed(name);
  edit(c);
  return replayCase(storageSubject(storage), c).then((run) => [
    ...new Set(run.steps.flatMap((s) => s.differences.map((d) => d.facet))),
  ]);
}

test("a changed expected decision, state, durable record or effect is reported on its own facet", async () => {
  const name = "successful_launch";
  expect(
    await differsOn(name, (c) => {
      const step = c.steps[0];
      if (step)
        step.decision = {
          kind: "refused",
          code: "grant-stale",
          catalogCode: true,
        };
    }),
  ).toContain("decision");
  expect(
    await differsOn(name, (c) => {
      const hosts = c.steps[0]?.state.hosts[0];
      if (hosts) hosts.enabledRevision = 9;
    }),
  ).toEqual(["state"]);
  expect(
    await differsOn(name, (c) => {
      const res = c.steps[2]?.state.reservations[0];
      if (res) res.invocation = 99;
    }),
  ).toEqual(["durable"]);
  expect(
    await differsOn(name, (c) => {
      const res = c.steps[3]?.state.reservations[0];
      if (res) res.receiptsIssued = 5;
    }),
  ).toEqual(["effects"]);
});

test("compareStep names the case, step, event and facet", () => {
  const c = caseNamed("successful_launch");
  const step = c.steps[0];
  if (!step) throw new Error("no step");
  const expected = expectedOf(step, c.initial);
  const found = compareStep("x", 4, step.event, expected, {
    decision: { kind: "ack" },
  });
  expect(found).toEqual([
    {
      case: "x",
      step: 4,
      event: "work.claim",
      facet: "decision",
      expected: { kind: "claimed" },
      observed: { kind: "ack" },
    },
  ]);
});

test("an operation with no rule, and a case with no replayed step, are failures", async () => {
  const subject = storageSubject(storage);
  const missing: ReplaySubject = {
    ...subject,
    operations: Object.fromEntries(
      Object.entries(subject.operations).filter(
        ([op]) => op !== "effect.reserve",
      ),
    ) as ReplaySubject["operations"],
  };
  const unknown = await replayCase(missing, caseNamed("successful_launch"));
  expect(unknown.problems.join()).toContain("no rule for effect.reserve");
  const none = await replayCase(subject, firstOwed());
  expect(none.problems.join()).toContain("no step was replayed");
});

function firstOwed(): ReplayCase {
  const c = caseNamed("incarnation_fence");
  c.steps = c.steps.filter((s) => s.event.op === "host.hello");
  return c;
}

test("an empty case list fails the gate", async () => {
  const empty = await runGate({
    root,
    cases: [],
    skip: ["evidence", "contract-cases", "faults", "archive"],
  });
  expect(empty.ok).toBe(false);
  expect(empty.stages.flatMap((s) => s.failures).join()).toContain(
    "no cases to replay",
  );
});

test("a stale archive fails the gate", async () => {
  const fresh = await runGate({
    root,
    cases,
    stages: ["cases", "archive"],
    replayed: report.runs,
    faults: report.faults,
  });
  expect(fresh.ok).toBe(true);
  expect(fresh.stages.map((s) => s.name)).toEqual(["cases", "archive"]);

  const changed = loadFreshCases();
  const extra = changed.at(-1);
  if (!extra) throw new Error("no extra case");
  const extraRuns = [
    await replayCase(contractSubject(root)([]), clone(extra)),
    await replayCase(storageSubject(storage), clone(extra)),
  ];
  const stale = await runGate({
    root,
    cases: changed,
    stages: ["cases", "archive"],
    replayed: [...report.runs, ...extraRuns],
    faults: report.faults,
  });
  expect(stale.ok).toBe(false);
  expect(stale.stages.map((s) => s.name)).toEqual(["cases", "archive"]);
  expect(
    stale.stages.find((s) => s.name === "archive")?.failures.join(),
  ).toContain("stale");
});

function loadFreshCases(): ReplayCase[] {
  const edited = clone(cases);
  const step = edited[0]?.steps[0];
  if (step) step.event = { ...step.event, attempt: 1 };
  edited.push({ ...clone(caseNamed("quarantine")), name: "extra_case" });
  return edited;
}

test("a fault that changes nothing is reported undetected", async () => {
  const result = await contractFaults(cases, contractSubject(root), {
    grant: {
      case: "successful_launch",
      step: 2,
      facet: "decision",
      decision: { kind: "admitted", invocation: 7 },
    },
  });
  expect(result[0]?.caught).toBe(false);
  expect(result[0]?.reason).toContain("no compared difference");
});

test("a mutated build that throws is not counted as caught", async () => {
  const first = STORAGE_FAULTS.rivalAfterExpiry.replacements.slice(0, 1);
  const results = await storageFaults(root, cases, storageSubject(storage), {
    rivalAfterExpiry: { replacements: first, note: "check only" },
  });
  expect(results).toHaveLength(1);
  expect(results[0]?.caught).toBe(false);
  expect(results[0]?.reason).toContain("the run threw");
});

test("two cases of one name are refused, since a name reproduces one case", () => {
  const [first] = cases;
  if (!first) throw new Error("no cases");
  expect(distinctCases(cases)).toEqual(cases);
  expect(() => distinctCases([...cases, clone(first)])).toThrow(
    `Two recorded cases are named ${first.name}`,
  );
});

test("a replaced text must occur exactly once", () => {
  const file = "a.ts";
  expect(() =>
    mutatedText(file, "x", [{ file, find: "y", replace: "z" }]),
  ).toThrow(MutationError);
  expect(() =>
    mutatedText(file, "xx", [{ file, find: "x", replace: "z" }]),
  ).toThrow(MutationError);
  expect(mutatedText(file, "xy", [{ file, find: "x", replace: "z" }])).toBe(
    "zy",
  );
});

test("a facet a layer stops observing without declaring it is a failure", async () => {
  const subject = contractSubject(root)([]);
  const silent: ReplaySubject = {
    ...subject,
    async open(replayed) {
      const session = await subject.open(replayed);
      return {
        async act(context) {
          const { effects: _effects, ...rest } = await session.act(context);
          return rest;
        },
        close: () => session.close(),
      };
    },
  };
  const run = await replayCase(silent, caseNamed("successful_launch"));
  expect(run.problems.join()).toContain("observed no effects for work.claim");
});

test("a step with nothing compared is not counted as compared", async () => {
  const contract = report.coverage.find((c) => c.subject === "contract");
  const storageRun = report.coverage.find((c) => c.subject === "storage");
  expect(contract?.stepsCompared).toBe(
    (contract?.stepsReplayed ?? 0) - (contract?.unobserved.decision ?? 0),
  );
  expect(contract?.stepsCompared).toBeGreaterThan(0);
  expect(storageRun?.stepsCompared).toBe(storageRun?.stepsReplayed);
});

test("the report names the facets a layer cannot observe and what is owed", () => {
  const contract = report.coverage.find((c) => c.subject === "contract");
  expect(contract?.unobserved.effects).toBeGreaterThan(0);
  const owed = report.coverage.flatMap((c) => c.owed.map((o) => o.issue));
  expect(owed).toContain(3559);
  expect(owed).toContain(3560);
});

test("every archived trace's command reproduces its difference", async () => {
  for (const f of report.faults) {
    const control = cases.find((c) => c.fault === f.fault);
    const name = f.layer === "model" ? control?.name : f.case;
    const seen = await reproduce(
      root,
      name ?? "",
      f.layer,
      f.layer === "model" ? undefined : f.fault,
    );
    expect(seen.differs).toBe(true);
  }
  const clean = await reproduce(
    root,
    "uncertain_bare_read",
    "storage",
    undefined,
  );
  expect(clean.differs).toBe(false);
});

test("the archive records how far each layer replays each case, so a change is stale", async () => {
  type Coverage = Record<
    string,
    Record<string, { status: string; stopsAt?: { issue: number } }>
  >;
  const archive = clone(report.archive) as { coverage: Coverage };
  expect(Object.keys(archive.coverage).sort()).toEqual(
    cases
      .filter((c) => c.fault === "none")
      .map((c) => c.name)
      .sort(),
  );
  expect(archive.coverage.claim_after_expiry?.storage).toMatchObject({
    status: "partial",
    stopsAt: { step: 2, operation: "work.claim", issue: 3559 },
  });
  expect(
    archive.coverage.interleave_revoke_after_consume?.storage,
  ).toMatchObject({ boundary: { step: 4, name: "receipt withheld" } });
  expect(await archiveProblems(root, archive)).toEqual([]);
  const full = archive.coverage.lost_reply_crash_recover?.storage;
  if (!full) throw new Error("no coverage");
  full.status = "partial";
  expect((await archiveProblems(root, archive)).join()).toContain("stale");
});

test("an unknown case, layer or fault is refused", async () => {
  await expect(reproduce(root, "nope", "storage", undefined)).rejects.toThrow(
    "No case named nope",
  );
  await expect(
    reproduce(root, "successful_launch", "nope", undefined),
  ).rejects.toThrow("Unknown subject nope");
  for (const layer of ["storage", "contract"])
    await expect(
      reproduce(root, "successful_launch", layer, "nope"),
    ).rejects.toThrow("fault nope");
  await expect(
    reproduce(root, "uncertain_bare_read", "model", "bareReadSettles"),
  ).rejects.toThrow("name a control case");
});

test("the text report names each owed issue, fault, stage and failure", () => {
  const text = formatReport(report);
  expect(text).toContain("owed by #3560");
  expect(text).toContain("fault anyGrant caught by storage");
  expect(text).toContain("alias storage effect.escalate: lease-lost reads as");
  expect(text).toContain("projection storage state, durable lease: ");
  expect(text).toContain(
    "not compared contract durable targetHeldBy: the stand-in holds",
  );
  expect(text).toEndWith(
    "OK: test readiness only; effect operations were checked at the storage layer",
  );
  const failed = formatReport({
    ...report,
    ok: false,
    firstFailureMs: 3,
    stages: report.stages.map((stage) =>
      stage.name === "evidence" ? { ...stage, failures: ["broken"] } : stage,
    ),
  });
  expect(failed).toContain("first failure after 3 ms");
  expect(failed).toContain("FAIL [evidence] broken");
  expect(failed).toEndWith("FAILED");
});

test("the replay CLI and host-revocation module load outside bun test without hub-program-install", () => {
  const probe = [
    'import { plugin } from "bun";',
    'import { dirname, relative, resolve } from "node:path";',
    "const root = process.cwd();",
    "const loaded = new Set<string>();",
    "plugin({",
    '  name: "replay-import-check",',
    "  setup(build) {",
    "    build.onResolve({ filter: /.*/ }, (args) => {",
    '      if (args.path.startsWith(".") && args.importer) {',
    "        loaded.add(",
    "          relative(root, resolve(dirname(args.importer), args.path)).replaceAll(",
    '            "\\\\",',
    '            "/",',
    "          ),",
    "        );",
    "      }",
    "      return undefined;",
    "    });",
    "  },",
    "});",
    'await import("./tools/formal/check-hub-replay.ts");',
    'const revocation = await import("./tools/formal/hub-replay/revocation.ts");',
    'if (typeof revocation.replayRevocation !== "function") {',
    '  throw new Error("replayRevocation missing");',
    "}",
    "console.log(JSON.stringify([...loaded].sort()));",
  ].join("\n");
  const run = Bun.spawnSync([process.execPath, "--no-env-file", "-e", probe], {
    cwd: root,
  });
  expectSpawnExit(run, 0);
  const loaded = JSON.parse(run.stdout.toString()) as string[];
  expect(loaded).toContain("tools/packages/hub-enrollment-fixture.ts");
  expect(loaded).toContain("tools/packages/hub-enrollment-helpers.ts");
  expect(loaded).not.toContain("tools/packages/hub-program-install.ts");
  expect(loaded).not.toContain("tools/packages/hub-enrollment-programs.ts");
});
