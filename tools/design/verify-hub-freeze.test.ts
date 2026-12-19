import { afterEach, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import * as reference from "./hub-page-admission.ts";
import { checkAuthority } from "../../design/hub-storage/check-authority.ts";
import { checkStorage } from "../../design/hub-storage/check.ts";
import { checkFreezeInputs } from "./hub-freeze-checks.ts";
import {
  baseInputSet,
  INPUT_SET,
  type InputSet,
  PAGE_CASES,
  readInputSet,
  refreshed,
  staleFields,
  versionProblems,
} from "./hub-freeze-inputs.ts";
import {
  loadPageCases,
  type Model,
  type PageCases,
  runPageCases,
} from "./hub-page-cases.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const HUB_DIRS = ["hub-protocol", "hub-storage", "hub-parity"];
/** Inputs the set digests outside the hub design trees. */
const FROZEN_FILES = ["tools/design/hub-page-admission.ts"];
const temps: string[] = [];
// A temporary repository has no relationship to the runner's event or branch.
const fixtureEnv = {
  ...process.env,
  BASE_BRANCH: "",
  DRIVE_PR_BASE_BRANCH: "",
  GITHUB_BASE_REF: "",
  GITHUB_EVENT_NAME: "",
  GITHUB_EVENT_PATH: "",
};

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** A temp tree holding copies of the hub design inputs only. */
function inputsCopy(withBase = true): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-freeze-"));
  temps.push(dir);
  for (const name of HUB_DIRS)
    cpSync(join(ROOT, "design", name), join(dir, "design", name), {
      recursive: true,
    });
  for (const file of FROZEN_FILES)
    cpSync(join(ROOT, file), join(dir, file), { recursive: true });
  if (withBase) {
    for (const args of [
      ["init", "--quiet"],
      ["add", "--force", INPUT_SET],
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        "commit",
        "--quiet",
        "-m",
        "Record baseline",
      ],
      ["update-ref", "refs/remotes/origin/main", "HEAD"],
    ]) {
      const run = Bun.spawnSync(["git", ...args], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expectSpawnExit(run, 0);
    }
  }
  return dir;
}

/** Link each entry of `from` into `dir` unless the copy already holds it. */
function linkRest(
  from: string,
  dir: string,
  copied: (path: string) => boolean,
) {
  mkdirSync(join(dir, from), { recursive: true });
  for (const entry of readdirSync(join(ROOT, from))) {
    const path = from ? `${from}/${entry}` : entry;
    if (!copied(path)) symlinkSync(join(ROOT, path), join(dir, path));
  }
}

/** A whole tree: hub inputs copied, everything else linked to this checkout. */
function fullCopy(): string {
  const dir = inputsCopy();
  const owned = ["design", ".git", "tools", "tools/design"];
  const copied = (path: string) =>
    owned.includes(path) ||
    FROZEN_FILES.includes(path) ||
    HUB_DIRS.some((d) => path === `design/${d}`);
  for (const from of ["", "tools", "tools/design", "design"])
    linkRest(from, dir, copied);
  return dir;
}

function edit(root: string, path: string, change: (text: string) => string) {
  const full = join(root, path);
  const before = readFileSync(full, "utf8");
  const after = change(before);
  expect(after).not.toBe(before);
  writeFileSync(full, after);
}

function editJson<T>(root: string, path: string, change: (value: T) => void) {
  const full = join(root, path);
  const value = JSON.parse(readFileSync(full, "utf8")) as T;
  change(value);
  writeFileSync(full, JSON.stringify(value));
}

/** Rewrite the input set so only the deliberate change is left to fail. */
function regenerate(root: string): void {
  const set = refreshed(root, readInputSet(root));
  writeFileSync(join(root, INPUT_SET), JSON.stringify(set));
}

const problems = (root: string) =>
  checkFreezeInputs(root, readInputSet(root), {});

describe("freeze gate command", () => {
  test("passes on this tree", () => {
    const run = Bun.spawnSync(
      [process.execPath, "tools/design/verify-hub-freeze.ts"],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(run, 0);
    expect(run.stdout.toString()).toContain("hub contract freeze: OK");
  });

  test("blocks a copy that admits a skipped page, listing the failure", () => {
    const root = fullCopy();
    editJson<PageCases>(root, PAGE_CASES, (cases) => {
      const skipped = cases.launchCases.find((c) => c.id === "page-skipped");
      if (skipped)
        skipped.expect = { reserve: "admitted", consume: "admitted" };
    });
    regenerate(root);
    const run = Bun.spawnSync(
      [process.execPath, "tools/design/verify-hub-freeze.ts", "--root", root],
      { cwd: ROOT, env: fixtureEnv, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(run, 1);
    const err = run.stderr.toString();
    expect(err).toContain(
      "FAIL: page regression page-skipped: reserve decided effect-forbidden, expected admitted",
    );
    expect(err).toContain("hub contract freeze: BLOCKED");
  });
});

describe("freeze inputs", () => {
  test("an untouched copy passes", () => {
    expect(problems(inputsCopy())).toEqual([]);
  });

  test.each<[string, (root: string) => void, RegExp]>([
    [
      "a required fact loses its location",
      (root) =>
        edit(root, "design/hub-storage/fact-matrix.md", (t) =>
          t.replace(
            "`attempt.granted_ms`, `effect.consumed_ms` | **Local.**",
            "None | **Deferred.**",
          ),
        ),
      /Grant, launch and wait times: required from the first deployment but Deferred/,
    ],
    [
      "a Stored fact names no storage column",
      (root) =>
        edit(root, "design/hub-storage/fact-matrix.md", (t) =>
          t.replace(
            "`host.schema.json#workResultTerminalPayload.learningSignals[].category`, `learning_signal.category`, `learning_signal.signal_id`",
            "`host.schema.json#workResultTerminalPayload.learningSignals[].category`",
          ),
        ),
      /Learning signals: Stored needs a wire path and a storage column/,
    ],
    [
      "a Deferred row has no explicit deferral",
      (root) =>
        editJson<InputSet>(root, INPUT_SET, (set) => {
          set.deferrals = set.deferrals.slice(1);
        }),
      /Per-area features at merge: Deferred without an explicit deferral/,
    ],
    [
      "a family is named but not registered",
      (root) =>
        edit(root, "design/hub-storage/operations.md", (t) =>
          t.replace(
            "The registry controls scope.",
            "Keep diagnostics in the `legend` family. The registry controls scope.",
          ),
        ),
      /event_record family legend: not registered/,
    ],
    [
      "the reserve target loses the page binding",
      (root) =>
        editJson<{ $defs: { launchTarget: { properties: object } } }>(
          root,
          "design/hub-protocol/schemas/effects.schema.json",
          (doc) => {
            const { reviewAssignment, ...rest } = doc.$defs.launchTarget
              .properties as Record<string, unknown>;
            expect(reviewAssignment).toBeDefined();
            doc.$defs.launchTarget.properties = rest;
          },
        ),
      /page handoff: launchTarget does not carry reviewAssignment/,
    ],
    [
      "a deferred handoff has no fixture proving the path closed",
      (root) =>
        editJson<InputSet>(root, INPUT_SET, (set) => {
          set.pageHandoff = "deferred";
        }),
      /page handoff deferred: no rejected fixture proves a paged launch is refused/,
    ],
    [
      "a required workflow is missing",
      (root) =>
        editJson<{ workflows: { id: string }[] }>(
          root,
          "design/hub-parity/workflows.json",
          (record) => {
            record.workflows = record.workflows.filter(
              (w) => w.id !== "skill:drive-pr",
            );
          },
        ),
      /required workflow skill:drive-pr: missing from workflows.json/,
    ],
    [
      "a conflict is open",
      (root) =>
        editJson<InputSet>(root, INPUT_SET, (set) => {
          set.conflicts.push({
            id: "unsettled",
            status: "open",
            subject: "a contract question",
            resolution: "",
          });
        }),
      /conflict unsettled: open/,
    ],
    [
      "a required regression case is deleted",
      (root) =>
        editJson<PageCases>(root, PAGE_CASES, (cases) => {
          cases.launchCases = cases.launchCases.filter(
            (c) => c.id !== "page-skipped",
          );
        }),
      /required regression page-skipped: missing from the page admission cases/,
    ],
    [
      "a deferred handoff still lets the reserve target carry a page",
      (root) =>
        editJson<InputSet>(root, INPUT_SET, (set) => {
          set.pageHandoff = "deferred";
        }),
      /page handoff deferred: launchTarget still carries reviewAssignment/,
    ],
    [
      "the version is not a positive integer",
      (root) =>
        editJson<InputSet>(root, INPUT_SET, (set) => {
          set.version = -1;
        }),
      /version must be a positive integer/,
    ],
  ])("blocks when %s", (_, change, message) => {
    const root = inputsCopy();
    change(root);
    regenerate(root);
    expect(problems(root).join("\n")).toMatch(message);
  });

  test("blocks an input edited without regenerating the set", () => {
    const root = inputsCopy();
    edit(root, "design/hub-storage/authority.sql", (t) => `${t}\n`);
    expect(problems(root)).toEqual([
      "input design/hub-storage/authority.sql: digest changed; run --write",
    ]);
  });

  test("--check fails only on stale derived fields and names the command", () => {
    const root = inputsCopy();
    const check = () =>
      Bun.spawnSync(
        [
          process.execPath,
          "tools/design/verify-hub-freeze.ts",
          "--check",
          "--root",
          root,
        ],
        { cwd: ROOT, env: fixtureEnv, stdout: "pipe", stderr: "pipe" },
      );
    expectSpawnExit(check(), 0);
    edit(root, "design/hub-parity/workflows.json", (t) => `${t}\n`);
    expectSpawnExit(check(), 0);
    edit(root, "design/hub-protocol/catalog.md", (t) => `${t}\n`);
    const stale = check();
    expectSpawnExit(stale, 1);
    expect(stale.stderr.toString()).toContain(
      "stale: input design/hub-protocol/catalog.md: digest changed",
    );
  });

  test.each([
    ["malformed JSON", "{ not json", /contract input set unreadable: .*JSON/],
    [
      "a misshapen set",
      '{"version": 1}',
      /contract input set unreadable: .*shape/,
    ],
  ])("--write refuses %s and leaves the file alone", (_, text, message) => {
    const root = inputsCopy();
    writeFileSync(join(root, INPUT_SET), text);
    const run = Bun.spawnSync(
      [
        process.execPath,
        "tools/design/verify-hub-freeze.ts",
        "--write",
        "--root",
        root,
      ],
      { cwd: ROOT, env: fixtureEnv, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(run, 1);
    expect(run.stderr.toString()).toMatch(message);
    expect(readFileSync(join(root, INPUT_SET), "utf8")).toBe(text);
  });

  test("requires a trusted baseline for --check", () => {
    const root = inputsCopy(false);
    const run = Bun.spawnSync(
      [
        process.execPath,
        "tools/design/verify-hub-freeze.ts",
        "--check",
        "--root",
        root,
      ],
      { cwd: ROOT, env: fixtureEnv, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(run, 1);
    expect(run.stderr.toString()).toContain(
      "cannot establish the trusted base snapshot",
    );
  });

  test("--write refuses invalid inventories before hashing", () => {
    const root = inputsCopy();
    editJson<InputSet>(root, INPUT_SET, (set) => {
      set.inputs = set.inputs.filter(
        (input) => input.path !== "design/hub-protocol/catalog.md",
      );
      set.inputs.push({
        path: "../../outside.json",
        role: "extra",
        sha256: "0".repeat(64),
      });
    });
    const before = readFileSync(join(root, INPUT_SET), "utf8");
    const run = Bun.spawnSync(
      [
        process.execPath,
        "tools/design/verify-hub-freeze.ts",
        "--write",
        "--root",
        root,
      ],
      { cwd: ROOT, env: fixtureEnv, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(run, 1);
    expect(run.stderr.toString()).toContain(
      "mandatory input design/hub-protocol/catalog.md is missing",
    );
    expect(run.stderr.toString()).toContain(
      "input ../../outside.json is outside the root",
    );
    expect(readFileSync(join(root, INPUT_SET), "utf8")).toBe(before);
  });

  test("--write refuses a case file it cannot read", () => {
    const root = inputsCopy();
    writeFileSync(join(root, PAGE_CASES), "[]");
    const before = readFileSync(join(root, INPUT_SET), "utf8");
    const run = Bun.spawnSync(
      [
        process.execPath,
        "tools/design/verify-hub-freeze.ts",
        "--write",
        "--root",
        root,
      ],
      { cwd: ROOT, env: fixtureEnv, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(run, 1);
    expect(run.stderr.toString()).toContain("not a page admission case set");
    expect(readFileSync(join(root, INPUT_SET), "utf8")).toBe(before);
  });

  test("regenerating bumps the version only when an input changes", () => {
    const root = inputsCopy();
    const set = readInputSet(root);
    expect(refreshed(root, set).version).toBe(set.version);
    edit(root, "design/hub-storage/authority.sql", (t) => `${t}\n`);
    const next = refreshed(root, set);
    expect(next.version).toBe(set.version + 1);
    expect(staleFields(root, next)).toEqual([]);
  });
});

describe("freeze checks beyond the editable lists", () => {
  test("a coordinated first-deployment deletion still blocks", () => {
    const root = inputsCopy();
    const fact = "Provider charge";
    edit(root, "design/hub-storage/fact-matrix.md", (t) =>
      t
        .split("\n")
        .filter((line) => !line.startsWith(`| ${fact} |`))
        .join("\n"),
    );
    editJson<InputSet>(root, INPUT_SET, (set) => {
      set.firstDeploymentFacts = set.firstDeploymentFacts.filter(
        (entry) => entry !== fact,
      );
    });
    regenerate(root);
    const found = problems(root).join("\n");
    expect(found).toContain(
      "Provider charge: required first-deployment fact missing from the input set",
    );
    expect(found).toContain(
      "Provider charge: required from the first deployment but missing from the fact matrix",
    );
  });

  test("an added first-deployment fact must also reach its reader", () => {
    const root = inputsCopy();
    editJson<InputSet>(root, INPUT_SET, (set) => {
      set.firstDeploymentFacts.push("Per-area features at merge");
    });
    regenerate(root);
    expect(problems(root).join("\n")).toContain(
      "Per-area features at merge: required from the first deployment but Deferred",
    );
  });

  test("the mandatory input inventory cannot shrink to empty", () => {
    const root = inputsCopy();
    editJson<InputSet>(root, INPUT_SET, (set) => {
      set.inputs = set.inputs.filter(
        (input) => input.path !== "design/hub-protocol/catalog.md",
      );
    });
    regenerate(root);
    expect(problems(root).join("\n")).toContain(
      "mandatory input design/hub-protocol/catalog.md is missing from the input set",
    );
  });

  test("an out-of-root input is refused before hashing", () => {
    const root = inputsCopy();
    editJson<InputSet>(root, INPUT_SET, (set) => {
      set.inputs.push({
        path: "../../etc/passwd",
        role: "bad",
        sha256: "0".repeat(64),
      });
    });
    expect(problems(root).join("\n")).toContain(
      "input ../../etc/passwd is outside the root",
    );
  });

  test("a nested malformed entry fails shape parsing", () => {
    const root = inputsCopy();
    editJson<InputSet>(root, INPUT_SET, (set) => {
      const first = set.deferrals[0];
      if (first) first.settledBy = "";
    });
    const run = Bun.spawnSync(
      [
        process.execPath,
        "tools/design/verify-hub-freeze.ts",
        "--write",
        "--root",
        root,
      ],
      { cwd: ROOT, env: fixtureEnv, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(run, 1);
    expect(run.stderr.toString()).toMatch(/not the input set shape/);
  });

  test("a required regression pins its guards and expectation", () => {
    const root = inputsCopy();
    editJson<PageCases>(root, PAGE_CASES, (cases) => {
      const skipped = cases.launchCases.find((c) => c.id === "page-skipped");
      if (skipped) skipped.expect = { consume: "effect-forbidden" };
    });
    regenerate(root);
    expect(problems(root).join("\n")).toContain(
      "required regression page-skipped: guards differ from the pinned OP-EFF-01, OP-EFF-02",
    );
  });

  test("rejects unregistered parsed write and query families", () => {
    const root = inputsCopy();
    writeFileSync(
      join(root, "design/hub-storage/extra.ts"),
      `
      const insert = "INSERT INTO event_record VALUES ('work','unregistered',1)";
      const query = "SELECT * FROM event_record WHERE family = 'unregistered'";
    `,
    );
    const found = problems(root);
    expect(found).toContain(
      "event_record write in extra.ts: does not name a registered family",
    );
    expect(found).toContain(
      "event_record query in extra.ts: does not name a registered family",
    );
  });

  test("duplicate and bodyless family rows are refused", () => {
    const root = inputsCopy();
    edit(root, "design/hub-storage/README.md", (t) => {
      const row = t
        .split("\n")
        .find((line) => line.startsWith("| `approval` |"));
      expect(row).toBeDefined();
      return t.replace(`${row}\n`, `${row}\n${row}\n`);
    });
    const found = problems(root).join("\n");
    expect(found).toContain("event_record family approval: registered twice");
  });

  test("an unknown reader operation is refused", () => {
    const root = inputsCopy();
    edit(root, "design/hub-storage/README.md", (t) =>
      t.replace(
        "| `OP-SRC-03`, `OP-SRC-06` and the approval",
        "| `OP-SRC-99`, `OP-SRC-06` and the approval",
      ),
    );
    expect(problems(root).join("\n")).toContain(
      "event_record family approval: unknown reader OP-SRC-99",
    );
  });

  test("version advances only on change against the trusted base", () => {
    const root = inputsCopy();
    const base = readInputSet(root);
    const unchanged = refreshed(root, base, base);
    expect(unchanged.version).toBe(base.version);
    expect(versionProblems(unchanged, base)).toEqual([]);
    expect(
      versionProblems({ ...unchanged, version: base.version + 1 }, base)[0],
    ).toMatch(/version must be/);
    const changed: InputSet = {
      ...base,
      requiredWorkflows: [...base.requiredWorkflows, "skill:extra"],
    };
    const next = refreshed(root, changed, base);
    expect(next.version).toBe(base.version + 1);
    expect(versionProblems(next, base)).toEqual([]);
    expect(
      versionProblems({ ...next, version: base.version }, base)[0],
    ).toMatch(/version must be/);
  });

  test("the storage verifiers run again after a mutation", async () => {
    const root = inputsCopy();
    await checkStorage(root);
    checkAuthority(root);
    edit(root, "design/hub-storage/fact-matrix.md", (t) =>
      t.replace("**Stored.**", "**Deferred.**"),
    );
    await expect(checkStorage(root)).rejects.toThrow();
    edit(root, "design/hub-storage/authority.sql", (t) =>
      t.replace("CHECK(received_ms>=0)", ""),
    );
    expect(() => checkAuthority(root)).toThrow();
  });

  test("deferred handoff keeps optional replay diagnostics", () => {
    const root = inputsCopy();
    editJson<PageCases>(root, PAGE_CASES, (cases) => {
      const first = cases.launchCases[0];
      if (first) cases.launchCases.push(structuredClone(first));
    });
    editJson<InputSet>(root, INPUT_SET, (set) => {
      set.pageHandoff = "deferred";
    });
    regenerate(root);
    expect(problems(root).join("\n")).toContain("case id listed twice");
  });
});

describe("review page admission regressions", () => {
  const cases = loadPageCases(join(ROOT, PAGE_CASES));

  test("the reference model decides every case as recorded", () => {
    expect(runPageCases(cases)).toEqual([]);
  });

  test("page digest uses the documented structured input", () => {
    const thread = { threadId: "t1", threadRevision: 2 };
    const finding = {
      sourceKind: "review",
      sourceId: "s1",
      sourceRevision: 4,
      findingId: "f1",
    };
    const input = {
      workId: "w7",
      attempt: 3,
      inventoryDigest: `sha256:${"5".repeat(64)}`,
      offset: 0,
      count: 2,
      total: 3,
      orderId: "order-0",
      targets: [thread, finding],
    };
    expect(reference.pageDigest(input)).toBe(
      "sha256:a340415ef1cce3923893b99f4cf1d61dff9b21b42b99d08ff71f5a342419d0ca",
    );
    expect(reference.pageDigest({ ...input, orderId: "order-1" })).toBe(
      "sha256:a3b420d41b6e11deacc4f093a753a3309b1e692b13a6790ae4811170d5a25716",
    );
    expect(
      reference.pageDigest({
        ...input,
        targets: [thread, { ...finding, sourceRevision: 5 }],
      }),
    ).toBe(
      "sha256:dcd488f6b22978d5065e59155d7f8f557cb24e40bfedcbf1f4cad0a2ee4f39a2",
    );
  });

  test("a settlement records both page result commitments", () => {
    const assignment = {
      inventoryDigest: "inv-a",
      offset: 0,
      count: 2,
      total: 5,
      orderId: "order-0",
      assignmentDigest: `sha256:${"1".repeat(64)}`,
      predecessorReservationId: null,
    };
    const launch = {
      reservationId: "r1",
      target: {
        workflow: "review.respond",
        workId: "w1",
        attempt: 1,
        reviewAssignment: assignment,
      },
      status: "consumed" as const,
      consumedSeq: 1,
    };
    const state = { inventories: [], launches: [launch] };
    expect(
      reference.settle(state, "r1", {
        kind: "launch-exited",
        exitCode: 0,
        pageResult: {
          assignmentDigest: assignment.assignmentDigest,
          resultDigest: `sha256:${"2".repeat(64)}`,
        },
      }),
    ).toBe("recorded");
    expect(
      reference.settle(state, "r1", {
        kind: "launch-exited",
        exitCode: 0,
        pageResult: {
          assignmentDigest: assignment.assignmentDigest,
          resultDigest: "",
        },
      }),
    ).toBe("reconciliation-proof-invalid");
    expect(
      reference.consume(
        {
          ...state,
          launches: [{ ...launch, status: "consumed" }],
        },
        "r1",
      ),
    ).toBe("already-consumed");
  });

  const unsafe: [string, Partial<Model>, RegExp][] = [
    [
      "consume that trusts the reservation",
      {
        consume: (state, id) =>
          state.launches.find((l) => l.reservationId === id)?.status ===
          "reserved"
            ? "admitted"
            : "effect-forbidden",
      },
      /page-replayed: consume decided admitted[\s\S]*inventory-expired-before-consume: consume decided admitted/,
    ],
    [
      "reserve that admits a continuation alone",
      {
        reserve: (state, id, target) =>
          target.reviewAssignment
            ? reference.reserve(state, id, target)
            : "admitted",
      },
      /continuation-alone: reserve decided admitted/,
    ],
    [
      "settlement that records a result on a non-zero exit",
      {
        settle: (state, id, settlement) =>
          settlement.kind === "launch-exited" && settlement.exitCode !== 0
            ? "recorded"
            : reference.settle(state, id, settlement),
      },
      /settle-result-nonzero-exit: settlement decided recorded/,
    ],
    [
      "proposal admitted with a coverage gap",
      { propose: () => "admitted" },
      /proposal-coverage-gap: proposal decided admitted/,
    ],
  ];

  test("a case serving an unknown inventory is reported", () => {
    const changed = structuredClone(cases);
    const first = changed.launchCases[0];
    if (first) first.served = ["inv-missing"];
    expect(runPageCases(changed).join("\n")).toMatch(
      /page-first: serves unknown inventory inv-missing/,
    );
  });

  test.each(unsafe)("an unsafe model fails: %s", (_, override, message) => {
    const found = runPageCases(cases, { ...reference, ...override });
    expect(found.join("\n")).toMatch(message);
  });
});

describe("the trusted base of the input set", () => {
  const git = (cwd: string, ...args: string[]) => {
    const run = Bun.spawnSync(
      [
        "git",
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "-c",
        "commit.gpgsign=false",
        "-c",
        "core.hooksPath=/dev/null",
        ...args,
      ],
      { cwd, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(run, 0);
    return run.stdout.toString().trim();
  };
  const setText = (version: number, digest: string) =>
    JSON.stringify({ version, aggregateDigest: digest.repeat(64) });

  /** A default branch with no input set, a program branch holding version 1, and a head beyond it. */
  function programRepo(): string {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-base-"));
    temps.push(dir);
    mkdirSync(join(dir, "design/hub-protocol"), { recursive: true });
    git(dir, "init", "--quiet");
    writeFileSync(join(dir, "README.md"), "base\n");
    git(dir, "add", "--force", "README.md");
    git(dir, "commit", "--quiet", "-m", "default branch");
    git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
    git(
      dir,
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    );
    writeFileSync(join(dir, INPUT_SET), setText(1, "a"));
    git(dir, "add", "--force", INPUT_SET);
    git(dir, "commit", "--quiet", "-m", "program branch");
    git(dir, "update-ref", "refs/remotes/origin/hub-1.0", "HEAD");
    writeFileSync(join(dir, INPUT_SET), setText(1, "b"));
    git(dir, "add", "--force", INPUT_SET);
    git(dir, "commit", "--quiet", "-m", "change");
    return dir;
  }

  test.each(["BASE_BRANCH", "DRIVE_PR_BASE_BRANCH", "GITHUB_BASE_REF"])(
    "%s cannot silently fall back to another branch",
    (key) => {
      const dir = programRepo();
      expect(baseInputSet(dir, { [key]: "missing" })).toContain(
        "origin/missing",
      );
    },
  );

  test.each(["", "0".repeat(40), "f".repeat(40), "HEAD"])(
    "a push requires a readable pre-push tip (%s)",
    (before) => {
      const dir = programRepo();
      const path = join(dir, "event.json");
      writeFileSync(path, JSON.stringify({ before }));
      const result = baseInputSet(dir, {
        GITHUB_EVENT_NAME: "push",
        GITHUB_EVENT_PATH: path,
      });
      expect(result).toContain("before");
      if (before) expect(result).toContain(before);
    },
  );

  test.each([
    ["pull request", true],
    ["push", true],
    ["push", false],
  ] as const)(
    "%s uses the previous freeze when changed=%j",
    (event, changed) => {
      const dir = inputsCopy(false);
      git(dir, "init", "--quiet");
      git(dir, "commit", "--quiet", "--allow-empty", "-m", "default branch");
      git(dir, "update-ref", "refs/remotes/origin/main", "HEAD");
      editJson<InputSet>(dir, INPUT_SET, (set) => {
        set.version = 2;
      });
      git(dir, "add", "--force", INPUT_SET);
      git(dir, "commit", "--quiet", "-m", "program branch");
      const before = git(dir, "rev-parse", "HEAD");
      git(dir, "update-ref", "refs/remotes/origin/hub-1.0", "HEAD");
      if (changed) edit(dir, "design/hub-protocol/catalog.md", (t) => `${t}\n`);
      editJson<InputSet>(dir, INPUT_SET, (set) => {
        set.version = 9;
      });
      git(dir, "commit", "--quiet", "-am", "change");
      const env = {
        ...fixtureEnv,
        BASE_BRANCH: "main",
        DRIVE_PR_BASE_BRANCH: "main",
        GITHUB_BASE_REF: "hub-1.0",
        GITHUB_EVENT_NAME: "pull_request",
      };
      if (event === "push") {
        git(dir, "update-ref", "refs/remotes/origin/hub-1.0", "HEAD");
        env.GITHUB_EVENT_NAME = "push";
        env.GITHUB_EVENT_PATH = join(dir, "event.json");
        writeFileSync(env.GITHUB_EVENT_PATH, JSON.stringify({ before }));
      }
      const run = (mode: string) =>
        Bun.spawnSync(
          [
            process.execPath,
            "tools/design/verify-hub-freeze.ts",
            mode,
            "--root",
            dir,
          ],
          { cwd: ROOT, env, stdout: "pipe", stderr: "pipe" },
        );
      expectSpawnExit(run("--write"), 0);
      expect(readInputSet(dir).version).toBe(changed ? 3 : 2);
      expectSpawnExit(run("--check"), 0);
    },
  );

  test("a change on a program branch is judged against that branch", () => {
    const dir = programRepo();
    expect(baseInputSet(dir, {})).toEqual({
      version: 1,
      aggregateDigest: "a".repeat(64),
    });
  });

  test("a pull request run is judged against its named target alone", () => {
    const dir = programRepo();
    git(dir, "update-ref", "refs/remotes/origin/hub-2.0", "HEAD");
    expect(baseInputSet(dir, { GITHUB_BASE_REF: "hub-1.0" })).toEqual({
      version: 1,
      aggregateDigest: "a".repeat(64),
    });
  });

  test("a branch that only has a hub- name, or this checkout's own, is no base", () => {
    const dir = programRepo();
    git(dir, "update-ref", "refs/remotes/origin/hub-example", "HEAD");
    git(dir, "update-ref", "refs/remotes/origin/hub-3.0", "HEAD");
    git(dir, "checkout", "--quiet", "-b", "hub-3.0");
    expect(baseInputSet(dir, {})).toEqual({
      version: 1,
      aggregateDigest: "a".repeat(64),
    });
  });

  test("a change beyond the default branch alone is judged against it", () => {
    const dir = programRepo();
    git(dir, "update-ref", "-d", "refs/remotes/origin/hub-1.0");
    expect(baseInputSet(dir, {})).toBeNull();
  });
});
