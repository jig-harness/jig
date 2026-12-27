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
  DIGEST_DIR,
  INPUT_SET,
  type InputSet,
  PAGE_CASES,
  readInputSet,
  snapshotId,
  writeDigests,
} from "./hub-freeze-inputs.ts";
import {
  loadPageCases,
  type Model,
  type PageCases,
  runPageCases,
} from "./hub-page-cases.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const HUB_DIRS = [
  "hub-protocol",
  "hub-storage",
  "hub-parity",
  "hub-contract-digests",
];
/** Inputs the set digests outside the hub design trees. */
const FROZEN_FILES = ["tools/design/hub-page-admission.ts"];
const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** A temp tree holding copies of the hub design inputs only. */
function inputsCopy(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-freeze-"));
  temps.push(dir);
  for (const name of HUB_DIRS)
    cpSync(join(ROOT, "design", name), join(dir, "design", name), {
      recursive: true,
    });
  for (const file of FROZEN_FILES)
    cpSync(join(ROOT, file), join(dir, file), { recursive: true });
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
  expect(writeDigests(root, readInputSet(root))).toEqual([]);
}

const problems = (root: string) => checkFreezeInputs(root, readInputSet(root));

function freezeCheck(root: string, mode = "--check") {
  return Bun.spawnSync(
    [
      process.execPath,
      "tools/design/verify-hub-freeze.ts",
      mode,
      "--root",
      root,
    ],
    { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
  );
}

describe("freeze gate command", () => {
  test("passes on this tree", () => {
    const run = Bun.spawnSync(
      [process.execPath, "tools/design/verify-hub-freeze.ts"],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(run, 0);
    expect(run.stdout.toString()).toContain("hub contract freeze: OK");
  }, 60_000);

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
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(run, 1);
    const err = run.stderr.toString();
    expect(err).toContain(
      "FAIL: page regression page-skipped: reserve decided effect-forbidden, expected admitted",
    );
    expect(err).toContain("hub contract freeze: BLOCKED");
  }, 60_000);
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
      "input design/hub-storage/authority.sql: digest changed",
    ]);
  });

  test("--check fails only on stale derived fields and names the command", () => {
    const root = inputsCopy();
    expectSpawnExit(freezeCheck(root), 0);
    edit(root, "design/hub-parity/workflows.json", (t) => `${t}\n`);
    expectSpawnExit(freezeCheck(root), 0);
    edit(root, "design/hub-protocol/catalog.md", (t) => `${t}\n`);
    const stale = freezeCheck(root);
    expectSpawnExit(stale, 1);
    expect(stale.stderr.toString()).toContain(
      "stale: input design/hub-protocol/catalog.md: digest changed",
    );
    expect(stale.stderr.toString()).toContain(
      "bun tools/design/verify-hub-freeze.ts --write",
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
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(run, 1);
    expect(run.stderr.toString()).toMatch(message);
    expect(readFileSync(join(root, INPUT_SET), "utf8")).toBe(text);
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
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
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
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(run, 1);
    expect(run.stderr.toString()).toContain("not a page admission case set");
    expect(readFileSync(join(root, INPUT_SET), "utf8")).toBe(before);
  });

  test("refresh identifies the same snapshot until an input changes", () => {
    const root = inputsCopy();
    const before = snapshotId(root);
    regenerate(root);
    expect(snapshotId(root)).toBe(before);
    edit(root, "design/hub-storage/authority.sql", (t) => `${t}\n`);
    regenerate(root);
    expect(snapshotId(root)).not.toBe(before);
  });

  test("refuses a partly migrated manifest", () => {
    const root = inputsCopy();
    editJson<InputSet & { version?: number }>(root, INPUT_SET, (set) => {
      set.version = 2;
    });
    const check = freezeCheck(root, "--write");
    expectSpawnExit(check, 1);
    expect(check.stderr.toString()).toContain("legacy field version");
  });

  test("refuses input and output symlinks", () => {
    const root = inputsCopy();
    const outside = inputsCopy();
    const source = "design/hub-storage/authority.sql";
    rmSync(join(root, source));
    symlinkSync(join(outside, source), join(root, source));
    const input = freezeCheck(root);
    expectSpawnExit(input, 1);
    expect(input.stderr.toString()).toContain("symbolic link");
    rmSync(join(root, source));
    cpSync(join(outside, source), join(root, source));
    rmSync(join(root, DIGEST_DIR), { recursive: true, force: true });
    symlinkSync(join(outside, DIGEST_DIR), join(root, DIGEST_DIR));
    const output = freezeCheck(root, "--write");
    expectSpawnExit(output, 2);
    expect(output.stderr.toString()).toContain("symbolic link");
  });

  test("a file name and a directory with its digest suffix can coexist", () => {
    const root = inputsCopy();
    const prefix = join(root, "design/hub-protocol/schemas/extra");
    writeFileSync(prefix, "source");
    mkdirSync(`${prefix}.sha256`);
    writeFileSync(join(`${prefix}.sha256`, "nested"), "another source");
    expectSpawnExit(freezeCheck(root, "--write"), 0);
    expectSpawnExit(freezeCheck(root), 0);
  });

  test("blocks a missing digest and an unrecorded decision edit", () => {
    const root = inputsCopy();
    const input = "design/hub-storage/authority.sql";
    rmSync(
      join(root, DIGEST_DIR, "d-design/d-hub-storage/f-authority.sql.sha256"),
    );
    const missing = freezeCheck(root);
    expectSpawnExit(missing, 1);
    expect(missing.stderr.toString()).toContain(
      `input ${input}: digest missing`,
    );
    expect(missing.stderr.toString()).toContain(
      "bun tools/design/verify-hub-freeze.ts --write",
    );
    regenerate(root);
    editJson<InputSet>(root, INPUT_SET, (set) => {
      set.$comment = "Changed decisions file";
    });
    expect(problems(root)).toEqual([`input ${INPUT_SET}: digest changed`]);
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
      { cwd: ROOT, stdout: "pipe", stderr: "pipe" },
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

  test.each<[string, (text: string) => string, RegExp]>([
    [
      "a reader the shared registry does not list",
      (t) =>
        t.replace(
          "| `OP-SRC-03`, `OP-SRC-06` and the approval",
          "| `OP-SRC-03`, `OP-SRC-04`, `OP-SRC-06` and the approval",
        ),
      /event_record family approval: reader OP-SRC-04 is not in the shared family registry/,
    ],
    [
      "a writer the family table omits",
      (t) =>
        t.replace(
          "| `OP-SRC-06`, refreshed by `OP-SRC-03` |",
          "| `OP-SRC-06` |",
        ),
      /event_record family approval: missing writer OP-SRC-03 from the README family table/,
    ],
  ])("the family table refuses %s", (_, change, message) => {
    const root = inputsCopy();
    edit(root, "design/hub-storage/README.md", change);
    regenerate(root);
    expect(problems(root).join("\n")).toMatch(message);
  });

  test("a family row's operation must be a whole token", () => {
    const root = inputsCopy();
    edit(root, "design/hub-storage/README.md", (t) =>
      t.replace(
        /^(\| `mergeability-attempt` \|.*\| )`OP-SRC-03`( \|[^|]*\|)$/m,
        "$1`OP-SRC-03x`$2",
      ),
    );
    regenerate(root);
    expect(problems(root).join("\n")).toContain(
      "event_record family mergeability-attempt: malformed writer OP-SRC-03x",
    );
  });

  test("families are checked against the registry of the tree at root", () => {
    const root = inputsCopy();
    edit(root, "design/hub-storage/families.ts", (t) =>
      t.replace(
        /(repair-place-wait[\s\S]*?readers: \[)"OP-VIEW-02"/,
        '$1"OP-VIEW-04", "OP-VIEW-02"',
      ),
    );
    expect(problems(root).join("\n")).toContain(
      "event_record family repair-place-wait: missing reader OP-VIEW-04 from the README family table",
    );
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

describe("merging contract inputs", () => {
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
  test("independent input refreshes merge in either order", () => {
    const dir = inputsCopy();
    git(dir, "init", "--quiet");
    git(dir, "add", ".");
    git(dir, "commit", "-m", "Shared inputs");
    const start = git(dir, "rev-parse", "HEAD");
    for (const [branch, path] of [
      ["host", "design/hub-protocol/schemas/host.schema.json"],
      ["effects", "design/hub-protocol/schemas/effects.schema.json"],
    ] as const) {
      git(dir, "checkout", "-b", branch, start);
      editJson<{ description?: string }>(dir, path, (schema) => {
        schema.description = `Contract change on ${branch}`;
      });
      expectSpawnExit(freezeCheck(dir, "--write"), 0);
      git(dir, "add", ".");
      git(dir, "commit", "-m", branch);
    }
    for (const [first, second] of [
      ["host", "effects"],
      ["effects", "host"],
    ] as const) {
      git(dir, "checkout", "--detach", first);
      git(dir, "-c", "rerere.enabled=false", "merge", "--no-edit", second);
      expect(problems(dir)).toEqual([]);
      expectSpawnExit(freezeCheck(dir), 0);
    }
  });
});
