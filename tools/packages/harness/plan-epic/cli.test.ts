/**
 * The command line: `snapshot` → `init-plan` → `propose` → `apply` through
 * files, in process over an in-memory tracker; exit codes at the process
 * boundary; and the planner's own exits against the tracker's failure classes.
 */
import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { OutboundError } from "../../../../plugin/shared/outbound/failure.ts";
import {
  DriftError,
  PartialApplyError,
  RenderVerificationError,
} from "../../../../packages/harness/src/skills/plan-epic/lib/apply.ts";
import {
  EXIT,
  isTrackerExit,
  UsageError,
} from "../../../../packages/harness/src/skills/plan-epic/lib/exits.ts";
import { failure } from "../../../../packages/harness/src/skills/plan-epic/lib/failure.ts";
import type { Snapshot } from "../../../../packages/harness/src/skills/plan-epic/lib/model.ts";
import { PlanError } from "../../../../packages/harness/src/skills/plan-epic/lib/plan.ts";
import { main } from "../../../../packages/harness/src/skills/plan-epic/plan-epic.ts";
import { block, child, snapshot } from "./fixtures.ts";
import { MemoryTracker, memoryIssue } from "./memory-tracker.ts";
import { fakeRuntime } from "./runtime-fixtures.ts";

const SCRIPT = join(
  import.meta.dir,
  "../../../../packages/harness/src/skills/plan-epic/plan-epic.ts",
);

async function scratch<T>(run: (dir: string) => Promise<T> | T): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "plan-epic-cli-"));
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function epicTracker(): MemoryTracker {
  const t = new MemoryTracker([
    memoryIssue("ENG-1", {
      isEpic: true,
      labels: ["epic"],
      priority: 2,
      description: "## Outcome\n\n- ship it",
    }),
    memoryIssue("ENG-2", { parent: "ENG-1", size: "large" }),
    memoryIssue("ENG-3", { parent: "ENG-1" }),
    memoryIssue("ENG-4", { parent: "ENG-1" }),
  ]);
  t.block("ENG-3", "ENG-2");
  return t;
}

/** Run a command in process, collecting what it prints. */
async function run(
  t: MemoryTracker,
  ...argv: string[]
): Promise<{ code: number; text: string }> {
  const lines: string[] = [];
  const code = await main(argv, (l) => lines.push(l), fakeRuntime(t));
  return { code, text: lines.join("\n") };
}

describe("snapshot → init-plan → propose → apply", () => {
  it("init-plan --out writes the skeleton to the file and says where", async () => {
    const t = epicTracker();
    await scratch(async (dir) => {
      const snapshotFile = join(dir, "snapshot.json");
      const planFile = join(dir, "plan.json");
      await run(t, "snapshot", "ENG-1", "--out", snapshotFile);
      const printed = await run(t, "init-plan", "--snapshot", snapshotFile);
      const written = await run(
        t,
        "init-plan",
        "--snapshot",
        snapshotFile,
        "--out",
        planFile,
      );
      expect(written.code).toBe(EXIT.ok);
      expect(written.text).toBe(`plan skeleton → ${planFile}`);
      expect(JSON.parse(readFileSync(planFile, "utf8"))).toEqual(
        JSON.parse(printed.text),
      );
    });
  });

  it("runs end to end through files, and the epic then lints clean", async () => {
    const t = epicTracker();
    await scratch(async (dir) => {
      const snapshotFile = join(dir, "snapshot.json");
      const planFile = join(dir, "plan.json");
      const made = await run(t, "snapshot", "ENG-1", "--out", snapshotFile);
      expect(made.code).toBe(EXIT.ok);
      expect(made.text).toBe(`ENG-1: 3 sub-issue(s) → ${snapshotFile}`);

      const skeleton = JSON.parse(
        (await run(t, "init-plan", "--snapshot", snapshotFile)).text,
      );
      // The live blocker is kept, with a reason that must be replaced.
      expect(skeleton.edges).toEqual([
        {
          from: "ENG-3",
          to: "ENG-2",
          kind: "dependency",
          reason: "existing tracker relation: confirm, re-kind or drop",
        },
      ]);
      expect(skeleton.intent).toStartWith("TODO");
      await expect(
        run(t, "propose", "--snapshot", snapshotFile, "--plan", planFile),
      ).rejects.toThrow(UsageError);

      const edited = {
        ...skeleton,
        intent: "The API lands first",
        criticalPathRationale: "The API chain controls delivery",
        edges: [
          {
            from: "ENG-2",
            to: "ENG-3",
            kind: "dependency",
            reason: "needs the API",
          },
        ],
        lanes: [{ name: "backend", issues: ["ENG-2", "ENG-3", "ENG-4"] }],
      };
      writeFileSync(planFile, JSON.stringify(edited));
      const proposal = JSON.parse(
        (
          await run(
            t,
            "propose",
            "--snapshot",
            snapshotFile,
            "--plan",
            planFile,
            "--format",
            "json",
          )
        ).text,
      );
      expect(proposal.rows.map((r: { key: string }) => r.key)).toContain(
        "edge+:ENG-2>ENG-3",
      );
      expect(typeof proposal.digest).toBe("string");
      const writes = t.writes.length;

      const first = await run(t, "apply", "ENG-1", "--plan", planFile);
      expect(first.code).toBe(EXIT.ok);
      expect(first.text).toContain("applied 0 row(s)");
      expect(first.text).toContain(`--approve ${proposal.digest}`);
      expect(t.writes.length).toBe(writes);

      const second = await run(
        t,
        "apply",
        "ENG-1",
        "--plan",
        planFile,
        "--approve",
        proposal.digest,
      );
      expect(second.code).toBe(EXIT.ok);
      expect(second.text).toContain("applied 5 row(s)");
      expect(t.issue("ENG-1").description).toContain("## Execution Plan");

      const after = await run(t, "snapshot", "ENG-1", "--out", snapshotFile);
      expect(after.code).toBe(EXIT.ok);
      const linted = await run(t, "lint", "--snapshot", snapshotFile);
      expect(linted.code).toBe(EXIT.ok);
      expect(linted.text).not.toContain("plan-stale");
      expect(JSON.parse(readFileSync(snapshotFile, "utf8")).version).toBe(1);
    });
  });

  it("reads a GitHub-style key (#12) as the epic argument", async () => {
    const t = new MemoryTracker([
      memoryIssue("#1", { isEpic: true, labels: ["epic"] }),
      memoryIssue("#2", { parent: "#1" }),
    ]);
    await scratch(async (dir) => {
      const file = join(dir, "s.json");
      const made = await run(t, "snapshot", "#1", "--out", file);
      expect(made.code).toBe(EXIT.ok);
      expect(
        (JSON.parse(readFileSync(file, "utf8")) as Snapshot).children[0]
          ?.identifier,
      ).toBe("#2");
    });
  });

  it("rejects an epic argument that is no key", async () => {
    await expect(
      run(epicTracker(), "snapshot", "not a key", "--out", "x.json"),
    ).rejects.toThrow(/needs an epic key/);
  });

  it("refuses an apply whose plan intent is still the placeholder", async () => {
    await scratch(async (dir) => {
      const planFile = join(dir, "plan.json");
      writeFileSync(
        planFile,
        JSON.stringify({ epic: "ENG-1", intent: "TODO — say what", lanes: [] }),
      );
      await expect(
        run(epicTracker(), "apply", "ENG-1", "--plan", planFile),
      ).rejects.toThrow(/TODO placeholder/);
    });
  });
});

describe("exit codes", () => {
  const cycle = (): Snapshot => {
    const snap = snapshot([child("ENG-2"), child("ENG-3")]);
    block(snap, "ENG-2", "ENG-3");
    block(snap, "ENG-3", "ENG-2");
    return snap;
  };

  it("lint exits 13 on a blocking finding and 0 on a warning", async () => {
    await scratch(async (dir) => {
      const bad = join(dir, "cycle.json");
      const ok = join(dir, "warn.json");
      writeFileSync(bad, JSON.stringify(cycle()));
      writeFileSync(
        ok,
        JSON.stringify(snapshot([child("ENG-2"), child("ENG-3")])),
      );
      const t = epicTracker();
      const blocked = await run(t, "lint", "--snapshot", bad);
      expect(blocked.code).toBe(EXIT.blocking);
      expect(blocked.text).toContain("ERROR cycle");
      const warned = await run(t, "lint", "--snapshot", ok, "--format", "json");
      expect(warned.code).toBe(EXIT.ok);
      expect(JSON.parse(warned.text).length).toBeGreaterThan(0);
    });
  });

  it("lint rejects a snapshot file that is not one, and a bad age flag, as usage errors", async () => {
    await scratch(async (dir) => {
      const file = join(dir, "x.json");
      writeFileSync(file, "{}");
      const t = epicTracker();
      await expect(run(t, "lint", "--snapshot", file)).rejects.toThrow(
        UsageError,
      );
      await expect(
        run(t, "lint", "--snapshot", join(dir, "missing.json")),
      ).rejects.toThrow(/cannot read/);
      writeFileSync(file, JSON.stringify(snapshot([])));
      await expect(
        run(t, "lint", "--snapshot", file, "--maxPlanAgeDays", "soon"),
      ).rejects.toThrow(/non-negative number/);
    });
  });

  it("maps each kind of error to the planner's own exit", () => {
    const row = { key: "k", needsApproval: false, op: {} } as never;
    const partial = (cause: unknown) =>
      new PartialApplyError(cause, [row], "abc", null);
    expect(failure(new UsageError("x")).code).toBe(EXIT.usage);
    expect(failure(new PlanError("x")).code).toBe(EXIT.usage);
    expect(failure(new DriftError("x")).code).toBe(EXIT.drift);
    expect(failure(partial(new DriftError("moved"))).code).toBe(EXIT.drift);
    const mismatch = new RenderVerificationError({
      epic: "ENG-1",
      expectedRender: "aaaaaaaaaaaa",
      actualRender: "bbbbbbbbbbbb",
      stampPresent: true,
    });
    expect(failure(mismatch).code).toBe(EXIT.renderMismatch);
    const mismatchReport = failure(partial(mismatch));
    expect(mismatchReport.code).toBe(EXIT.renderMismatch);
    expect(mismatchReport.lines.join("\n")).toContain("do not retry blindly");
    expect(failure(partial(new Error("boom"))).code).toBe(EXIT.partial);
    expect(failure(new Error("boom")).code).toBe(EXIT.error);
    const report = failure(partial(new Error("boom"))).lines.join("\n");
    expect(report).toContain("Applied rows: k");
    expect(report).toContain("Changeset digest: abc");
  });

  it("passes a tracker failure's class through, alone or under a partial apply", () => {
    const classes = {
      "rate-limited": 5,
      unreachable: 6,
      "too-costly": 7,
      "server-fault": 8,
      unauthorized: 9,
      "not-found": 10,
      invalid: 11,
    } as const;
    for (const [name, code] of Object.entries(classes)) {
      const error = new OutboundError(name as keyof typeof classes, "reason");
      expect(failure(error).code).toBe(code);
      expect(failure(error).lines[0]).toContain(name.toUpperCase());
      const under = failure(new PartialApplyError(error, [], "d", null));
      expect(under.code).toBe(code);
      expect(under.lines.join("\n")).toContain("Applied rows: (none)");
    }
  });

  it("keeps every exit of its own clear of the tracker's failure classes", () => {
    const own = Object.values(EXIT);
    expect(new Set(own).size).toBe(own.length);
    for (const code of own) expect(isTrackerExit(code)).toBe(false);
    expect(own.filter((c) => c >= 5 && c <= 11)).toEqual([]);
    for (const code of [5, 6, 7, 8, 9, 10, 11])
      expect(isTrackerExit(code)).toBe(true);
  });

  it("apply exits 14 on a failed audit comment, and 4 on residue", async () => {
    const t = epicTracker();
    await scratch(async (dir) => {
      const planFile = join(dir, "plan.json");
      writeFileSync(
        planFile,
        JSON.stringify({
          epic: "ENG-1",
          intent: "Chain",
          criticalPathRationale: "The chain controls delivery",
          edges: [
            { from: "ENG-3", to: "ENG-2", kind: "dependency", reason: "kept" },
          ],
          lanes: [{ name: "all", issues: ["ENG-2", "ENG-3", "ENG-4"] }],
        }),
      );
      const proposal = await run(t, "apply", "ENG-1", "--plan", planFile);
      const digest = /--approve (\w+)/.exec(proposal.text)?.[1] as string;
      t.failOn = (op, args) =>
        op === "postComment" && args === "ENG-1"
          ? new Error("comments down")
          : undefined;
      const done = await run(
        t,
        "apply",
        "ENG-1",
        "--plan",
        planFile,
        "--approve",
        digest,
      );
      expect(done.code).toBe(EXIT.auditComment);
      expect(done.text).toContain("the audit comment failed to post");
    });
  });
});

describe("residue after apply", () => {
  it("exits 4 and names the rows still differing when the tracker drops a write", async () => {
    const t = epicTracker();
    await scratch(async (dir) => {
      const planFile = join(dir, "plan.json");
      writeFileSync(
        planFile,
        JSON.stringify({
          epic: "ENG-1",
          intent: "Chain",
          criticalPathRationale: "The chain controls delivery",
          edges: [
            { from: "ENG-3", to: "ENG-2", kind: "dependency", reason: "kept" },
          ],
          lanes: [{ name: "all", issues: ["ENG-2", "ENG-3", "ENG-4"] }],
        }),
      );
      const proposal = await run(t, "apply", "ENG-1", "--plan", planFile);
      const digest = /--approve (\w+)/.exec(proposal.text)?.[1] as string;
      // The tracker accepts the description write and keeps nothing.
      t.updateIssue = async (key, patch) => {
        t.writes.push(`updateIssue ${key} ${Object.keys(patch).join(",")}`);
        if (patch.priority !== undefined)
          t.issue(key).priority = patch.priority;
      };
      const done = await run(
        t,
        "apply",
        "ENG-1",
        "--plan",
        planFile,
        "--approve",
        digest,
      );
      expect(done.code).toBe(EXIT.partial);
      expect(done.text).toContain("RESIDUE");
      expect(done.text).toContain("render:");
    });
  });
});

describe("the process boundary", () => {
  const spawn = (args: string[], cwd: string) =>
    spawnSync(process.execPath, [SCRIPT, ...args], {
      cwd,
      env: { ...process.env, JIG_OVERLAY: "" },
    });

  it("exits 2 for an unknown subcommand and for a sweep flag it does not take, with the message alone", async () => {
    await scratch((dir) => {
      const unknown = spawn(["bogus"], dir);
      expectSpawnExit(
        {
          exitCode: unknown.status,
          stdout: unknown.stdout,
          stderr: unknown.stderr,
        },
        EXIT.usage,
        "unknown subcommand",
      );
      expect(String(unknown.stderr)).toContain('unknown subcommand "bogus"');
      const sweep = spawn(["sweep", "--format", "jsno"], dir);
      expectSpawnExit(
        { exitCode: sweep.status, stdout: sweep.stdout, stderr: sweep.stderr },
        EXIT.usage,
        "sweep format",
      );
      // A usage error prints its one line, never a stack.
      expect(String(sweep.stderr)).toBe(
        '--format must be "json" (got "jsno")\n',
      );
    });
  });

  it("exits 13 on a blocking lint finding, from a snapshot file alone", async () => {
    await scratch((dir) => {
      const snap = snapshot([child("ENG-2"), child("ENG-3")]);
      block(snap, "ENG-2", "ENG-3");
      block(snap, "ENG-3", "ENG-2");
      writeFileSync(join(dir, "s.json"), JSON.stringify(snap));
      const r = spawn(
        ["lint", "--snapshot", join(dir, "s.json"), "--maxPlanAgeDays", "30"],
        dir,
      );
      expectSpawnExit(
        { exitCode: r.status, stdout: r.stdout, stderr: r.stderr },
        EXIT.blocking,
        "lint",
      );
      expect(String(r.stdout)).toContain("cycle");
    });
  });

  it("exits 1, naming the configuration, where the repository has no tracker configured", async () => {
    await scratch((dir) => {
      const r = spawn(["snapshot", "ENG-1", "--out", join(dir, "s.json")], dir);
      expectSpawnExit(
        { exitCode: r.status, stdout: r.stdout, stderr: r.stderr },
        EXIT.error,
        "snapshot without a tracker",
      );
      expect(String(r.stderr)).toMatch(/configuration|issue_tracker/i);
    });
  });
});
