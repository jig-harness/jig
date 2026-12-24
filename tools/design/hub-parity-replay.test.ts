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
import { loadReleases, readInventory } from "./hub-parity/baseline.ts";
import {
  type Deletion,
  DELETIONS_FILE,
  deletionRows,
  matches,
  provenRuns,
  type ReplayRecord,
  replayPath,
  replayProblems,
  runAreas,
} from "./hub-parity/replay.ts";

const PARITY = resolve(import.meta.dir, "..", "..", "design", "hub-parity");
const temps: string[] = [];

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** A copy of the parity folder to break one fact at a time. */
function parityCopy(): string {
  const dir = mkdtempSync(join(tmpdir(), "hub-parity-replay-"));
  temps.push(dir);
  cpSync(PARITY, dir, { recursive: true });
  return dir;
}

function lastTag(dir: string): string {
  const index = JSON.parse(
    readFileSync(join(dir, "release-baseline.json"), "utf8"),
  ) as { releases: string[] };
  const tag = index.releases.at(-1);
  if (tag === undefined) throw new Error("no captured release");
  return tag;
}

function editRecord(dir: string, edit: (record: ReplayRecord) => void): void {
  const path = replayPath(dir, lastTag(dir));
  const record = JSON.parse(readFileSync(path, "utf8")) as ReplayRecord;
  edit(record);
  writeFileSync(path, JSON.stringify(record));
}

function editDeletions(dir: string, edit: (list: Deletion[]) => void): void {
  const path = join(dir, DELETIONS_FILE);
  const file = JSON.parse(readFileSync(path, "utf8")) as {
    deletions: Deletion[];
  };
  edit(file.deletions);
  writeFileSync(path, JSON.stringify(file));
}

const problems = (dir: string) => replayProblems(dir, readInventory(dir));

describe("the deletion list", () => {
  test("a prefix covers its own id, its subcommands and, ending in ':', every id it starts", () => {
    expect(matches("cli:dispatch", "cli:dispatch")).toBe(true);
    expect(matches("cli:dispatch", "cli:dispatch result")).toBe(true);
    expect(matches("cli:dispatch", "cli:dispatcher")).toBe(false);
    expect(matches("dispatcher:", "dispatcher:red-base")).toBe(true);
    expect(matches("dispatcher:", "cli:dispatcher:x")).toBe(false);
  });

  test("the most specific prefix owns a workflow, and a retirement needs no run", () => {
    const deletions: Deletion[] = [
      { issue: "a", workflows: ["cli:dispatch"], areas: ["plugin/dispatch"] },
      { issue: "b", workflows: ["cli:dispatch dashboard"], areas: ["dash"] },
    ];
    const rows = deletionRows(deletions, [
      { id: "cli:dispatch dashboard" },
      { id: "cli:dispatch probe", retirement: "catalog.md#retired" },
      { id: "cli:hub" },
    ]);
    expect(rows).toEqual([
      {
        id: "cli:dispatch dashboard",
        deletion: "b",
        disposition: "replayed",
        areas: ["dash"],
      },
      {
        id: "cli:dispatch probe",
        deletion: "a",
        disposition: "retired",
        retirement: "catalog.md#retired",
      },
    ]);
  });

  test("an area inside another listed area runs once, with the outer one", () => {
    expect(
      runAreas([
        { issue: "a", workflows: ["x"], areas: ["outer", "dash"] },
        { issue: "b", workflows: ["y"], areas: ["outer/inner"] },
      ]),
    ).toEqual(["dash", "outer"]);
  });
});

describe("the archived replay", () => {
  test("only a passing run of the same bytes spares a later replay", () => {
    const dir = parityCopy();
    const captured = loadReleases(dir).records.find(
      ({ tag }) => tag === lastTag(dir),
    );
    if (captured === undefined) throw new Error("no captured release");
    const areas = ["plugin/hub", "plugin/send", "plugin/worker"];
    const proven = (release = captured) =>
      provenRuns(dir, release, areas, true).map(({ area }) => area);
    expect(proven()).toEqual(areas);
    editRecord(dir, (record) => {
      record.bun = "1.0.0";
      for (const run of record.runs)
        if (run.area === "plugin/send") run.bun = "0.9.0";
        else delete run.bun;
    });
    expect(
      provenRuns(dir, captured, areas, true).map(({ bun }) => bun),
    ).toEqual(["1.0.0", "0.9.0", "1.0.0"]);
    editRecord(dir, (record) => {
      for (const run of record.runs) {
        if (run.area === "plugin/send") run.failed = 1;
        if (run.area === "plugin/worker") run.warm = null;
      }
    });
    expect(proven()).toEqual(["plugin/hub"]);
    expect(proven({ ...captured, digest: "other" })).toEqual([]);
    expect(proven({ ...captured, commit: "other" })).toEqual([]);
  });

  test("every workflow on this tree's deletion list keeps a passing replay or a retirement", () => {
    expect(problems(PARITY)).toEqual([]);
  });

  test("a failing run leaves each kept workflow of its area without proof", () => {
    const dir = parityCopy();
    editRecord(dir, (record) => {
      const run = record.runs.find((r) => r.area === "plugin/hub");
      if (run === undefined) throw new Error("no plugin/hub run");
      run.failed = 1;
    });
    const found = problems(dir);
    expect(found).toContain(
      `cli:hub serve: #3655 removes the checks of plugin/hub, and no passing replay against ${lastTag(dir)} covers it`,
    );
    expect(found.some((p) => p.startsWith("cli:hub release-owner"))).toBe(
      false,
    );
  });

  test("a run that executed no test is no proof", () => {
    const dir = parityCopy();
    editRecord(dir, (record) => {
      for (const run of record.runs)
        if (run.area === "plugin/send") run.tests = 0;
    });
    expect(problems(dir).some((p) => p.startsWith("cli:send:"))).toBe(true);
  });

  test("a run with only skipped tests is no proof", () => {
    const dir = parityCopy();
    editRecord(dir, (record) => {
      const run = record.runs.find((r) => r.area === "plugin/send");
      if (run === undefined) throw new Error("no plugin/send run");
      run.skipped = run.tests;
    });
    expect(problems(dir).some((p) => p.startsWith("cli:send:"))).toBe(true);
  });

  test("a warm run that skipped its checks fails the area's proof", () => {
    const dir = parityCopy();
    editRecord(dir, (record) => {
      const run = record.runs.find((r) => r.area === "plugin/worker");
      if (run === undefined || run.warm === null)
        throw new Error("no warm plugin/worker run");
      run.warm.skipped = run.warm.tests;
    });
    expect(problems(dir).some((p) => p.startsWith("cli:worker"))).toBe(true);
  });

  test("a warm run without its own counts is not a replay record", () => {
    const dir = parityCopy();
    editRecord(dir, (record) => {
      const run = record.runs.find((r) => r.area === "plugin/hub");
      if (run === undefined || run.warm === null)
        throw new Error("no warm plugin/hub run");
      delete (run.warm as unknown as Record<string, unknown>).tests;
    });
    expect(
      problems(dir).some((p) => p.includes("is not a replay record")),
    ).toBe(true);
  });

  test("a negative or fractional count is not a replay record", () => {
    const cold = parityCopy();
    editRecord(cold, (record) => {
      const run = record.runs.find((r) => r.area === "plugin/send");
      if (run === undefined) throw new Error("no plugin/send run");
      run.tests = 0;
      run.skipped = -1;
    });
    expect(
      problems(cold).some((p) => p.includes("is not a replay record")),
    ).toBe(true);

    const warm = parityCopy();
    editRecord(warm, (record) => {
      const run = record.runs.find((r) => r.area === "plugin/worker");
      if (run === undefined || run.warm === null)
        throw new Error("no warm plugin/worker run");
      run.warm.skipped = -1;
    });
    expect(
      problems(warm).some((p) => p.includes("is not a replay record")),
    ).toBe(true);

    const fractional = parityCopy();
    editRecord(fractional, (record) => {
      const run = record.runs.find((r) => r.area === "plugin/ask");
      if (run === undefined) throw new Error("no plugin/ask run");
      run.tests = 1.5;
    });
    expect(
      problems(fractional).some((p) => p.includes("is not a replay record")),
    ).toBe(true);
  });

  test("the deletion list is required, not read as empty", () => {
    const dir = parityCopy();
    rmSync(join(dir, DELETIONS_FILE));
    expect(problems(dir)).toContain(`${DELETIONS_FILE} is missing`);
  });

  test("a replay of other bytes than the captured release is refused", () => {
    const dir = parityCopy();
    editRecord(dir, (record) => {
      record.digest = "0".repeat(64);
    });
    expect(problems(dir)).toContain(
      `${lastTag(dir)}: the replayed tree is not the captured release's bytes (commit or digest differs)`,
    );
  });

  test("a missing record, a missing run and a stale workflow list each fail", () => {
    const missing = parityCopy();
    rmSync(replayPath(missing, lastTag(missing)));
    expect(problems(missing)[0]).toContain("no replay record");

    const unrun = parityCopy();
    editRecord(unrun, (record) => {
      record.runs = record.runs.filter((r) => r.area !== "plugin/worker");
    });
    expect(problems(unrun)).toContain(
      `${lastTag(unrun)}: the replay record has no run of plugin/worker`,
    );

    const stale = parityCopy();
    editRecord(stale, (record) => {
      record.workflows = record.workflows.filter((w) => w.id !== "cli:ask");
    });
    expect(
      problems(stale).some((p) => p.includes("does not list cli:ask")),
    ).toBe(true);
  });

  test("a listed prefix that names no workflow fails", () => {
    const dir = parityCopy();
    editDeletions(dir, (list) => {
      list[0]?.workflows.push("cli:nothing");
    });
    expect(problems(dir)).toContain(
      `${DELETIONS_FILE}: #3654 lists cli:nothing, which names no workflow of the inventory`,
    );
  });

  test("a changed area list or retirement reference no longer matches the record", () => {
    const areas = parityCopy();
    editRecord(areas, (record) => {
      const row = record.workflows.find((w) => w.id === "cli:send");
      if (row === undefined || row.areas === undefined)
        throw new Error("no replayed cli:send row");
      row.areas = ["plugin/send", "plugin/ask"];
    });
    expect(
      problems(areas).some((p) => p.includes("does not list cli:send")),
    ).toBe(true);

    const retirement = parityCopy();
    editRecord(retirement, (record) => {
      const row = record.workflows.find((w) => w.id === "cli:dispatch");
      if (row === undefined) throw new Error("no cli:dispatch row");
      row.retirement = "design/hub-protocol/catalog.md#other";
    });
    expect(
      problems(retirement).some((p) =>
        p.includes("does not list cli:dispatch"),
      ),
    ).toBe(true);
  });

  test("a deletion list that adds an already-replayed area fails the stale row", () => {
    const dir = parityCopy();
    editDeletions(dir, (list) => {
      const deletion = list.find((d) => d.issue === "#3654");
      if (deletion === undefined) throw new Error("no #3654 deletion");
      deletion.areas.push("plugin/hub");
    });
    expect(
      problems(dir).some((p) => p.includes("does not list cli:worker")),
    ).toBe(true);
  });
});
