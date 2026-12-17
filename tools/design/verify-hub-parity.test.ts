import { afterEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  type Case,
  loadCases,
  parseCase,
  runCase,
} from "./hub-parity/cases.ts";
import { compare } from "./hub-parity/compare.ts";
import type { Faults } from "./hub-parity/model.ts";
import { type Workflow, verifyHubParity } from "./hub-parity/inventory.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const PARITY = join(REPO_ROOT, "design", "hub-parity");
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function copyParity(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-parity-"));
  temps.push(dir);
  cpSync(PARITY, dir, { recursive: true });
  return dir;
}

function editWorkflows(
  dir: string,
  edit: (list: Workflow[]) => Workflow[],
): void {
  const path = join(dir, "workflows.json");
  const record = JSON.parse(readFileSync(path, "utf8")) as {
    workflows: Workflow[];
  };
  record.workflows = edit(record.workflows);
  writeFileSync(path, JSON.stringify(record));
}

function editCase(dir: string, id: string, edit: (c: Case) => void): void {
  const path = join(dir, "cases", `${id}.json`);
  const c = JSON.parse(readFileSync(path, "utf8")) as Case;
  edit(c);
  writeFileSync(path, JSON.stringify(c));
}

function caseOf(id: string): Case {
  const loaded = loadCases(join(PARITY, "cases")).get(id);
  if (!loaded) throw new Error(`no case ${id}`);
  return loaded.case;
}

describe("hub parity record", () => {
  test("every supported workflow maps to a passing case or a retirement", () => {
    expect(verifyHubParity(REPO_ROOT)).toEqual([]);
  });

  test("removing a workflow's entry fails the completeness check", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) => list.filter((w) => w.id !== "skill:followup"));
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "skill:followup is supported by the release but has no parity entry",
    );
  });

  test("removing a dispatcher action's entry fails the completeness check", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.filter((w) => w.id !== "dispatcher:red-base"),
    );
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      'dispatcher action "Red-base detection & check (`red-base-check`)" needs exactly one parity entry',
    );
  });

  test("removing a mapped case fails the completeness check", () => {
    const dir = copyParity();
    rmSync(join(dir, "cases", "followup-settle.json"));
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "skill:followup: case followup-settle does not exist",
    );
  });

  test("an entry without a case or a retirement fails", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.map((w) => (w.id === "skill:review" ? { ...w, cases: [] } : w)),
    );
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "skill:review: map it to cases or to a retirement, exactly one of the two",
    );
  });

  test("a retirement must name an existing design section", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.map((w) =>
        w.id === "cli:dispatch"
          ? {
              ...w,
              retirement: "design/hub-protocol/catalog.md#no-such-section",
            }
          : w,
      ),
    );
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "cli:dispatch: retirement design/hub-protocol/catalog.md#no-such-section names no design section",
    );
  });

  test("removing the overlap case leaves a required condition uncovered", () => {
    const dir = copyParity();
    editWorkflows(dir, (list) =>
      list.map((w) => ({
        ...w,
        ...(w.cases
          ? { cases: w.cases.filter((c) => c !== "overlap-takeover") }
          : {}),
      })),
    );
    rmSync(join(dir, "cases", "overlap-takeover.json"));
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "no case exercises overlap-takeover",
    );
  });

  test("an overlap case must inherit a writer, a hold and an uncertain effect", () => {
    const dir = copyParity();
    editCase(dir, "overlap-takeover", (c) => {
      if (c.prior) c.prior.holds = [];
    });
    expect(verifyHubParity(REPO_ROOT, dir)).toContain(
      "case overlap-takeover: an overlap case needs a prior writer, an active hold and an uncertain effect",
    );
  });
});

describe("acceptance comparison", () => {
  test("an unexplained difference fails acceptance", () => {
    const c = caseOf("stopped-fleet");
    c.differences = c.differences.filter((d) => d.id !== "sandbox/app#1");
    expect(runCase(c)).toContain(
      "unexplained difference in work:sandbox/app#1",
    );
  });

  test("a declared difference that does not occur fails acceptance", () => {
    const c = caseOf("pickup");
    c.differences.push({
      dimension: "effects",
      id: "pickup:sandbox/app#99",
      class: "earlier-visibility",
      reason: "never happens",
    });
    expect(runCase(c)).toContain(
      "expected difference effects:pickup:sandbox/app#99 did not occur",
    );
  });

  test("a duplicate sandbox effect fails acceptance", () => {
    const c = caseOf("pending-decision-recovery");
    expect(runCase(c, { forgetOnCrash: true })).toContain(
      "duplicate sandbox effect duty.notice:sandbox/app#4 (2×)",
    );
    expect(
      runCase(caseOf("lost-reply"), { resendPossiblySent: true }),
    ).toContain("duplicate sandbox effect pickup:sandbox/app#1 (2×)");
  });

  test("any attempted production effect fails acceptance", () => {
    const outcome = {
      work: [],
      blockers: [],
      decisions: [],
      receipts: [],
      effects: [],
    };
    const failures = compare(
      outcome,
      outcome,
      [],
      [
        {
          effect: "pickup:sandbox/app#1",
          receiver: "https://forge.example/app",
          at: 0,
        },
      ],
      ["sandbox://app"],
    );
    expect(failures).toContain(
      "production effect attempted: pickup:sandbox/app#1 to https://forge.example/app",
    );
  });
});

describe("case isolation", () => {
  const text = readFileSync(
    join(PARITY, "cases", "fresh-startup.json"),
    "utf8",
  );

  test("a case may not import legacy plugin state", () => {
    const c = JSON.parse(text) as Record<string, unknown>;
    c.legacy = { stateDatabase: "~/.jig/state.sqlite" };
    expect(parseCase(JSON.stringify(c)).problems).toContain(
      "unknown field legacy: a case starts from enrollment and source observations alone",
    );
  });

  test("a case may not send to a production receiver or carry production text", () => {
    const c = JSON.parse(text) as Case;
    const target = c.enrollment.targets[0];
    if (target) target.receiver = "https://api.github.com/repos/owner/app";
    const { problems } = parseCase(JSON.stringify(c));
    expect(problems).toContain(
      "target sandbox/app sends to https://api.github.com/repos/owner/app, not an isolated receiver",
    );
    expect(problems.some((p) => p.startsWith("carries production text"))).toBe(
      true,
    );
  });
});

describe("cases catch a candidate missing a guard", () => {
  const faulted: [string, Faults][] = [
    ["overlap-takeover", { ignorePause: true }],
    ["reordered-events", { ignoreRevision: true }],
    ["narrower-grant", { ignoreGrant: true }],
    ["pending-decision-recovery", { forgetOnCrash: true }],
    ["lost-reply", { resendPossiblySent: true }],
  ];
  for (const [id, faults] of faulted) {
    test(`${id} fails with ${Object.keys(faults).join(", ")}`, () => {
      expect(runCase(caseOf(id))).toEqual([]);
      expect(runCase(caseOf(id), faults).length).toBeGreaterThan(0);
    });
  }

  test("overlapping targets stay paused until the writer is fenced and every inherited effect settles", () => {
    const failures = runCase(caseOf("overlap-takeover"), { ignorePause: true });
    expect(failures).toContain('at 0s expected paused ["sandbox/app"], got []');
  });
});
