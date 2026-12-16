/**
 * The command: a demonstration prints the report with its disclaimer, a
 * log file and forge facts read from disk give the same study as JSON, and
 * every usage error exits 2 instead of printing a report.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { DAY, ended, HOUR, heartbeat, need, T0 } from "./test-rows.ts";

const SCRIPT = resolve(import.meta.dir, "study.ts");

function run(...args: string[]) {
  const result = Bun.spawnSync(["bun", SCRIPT, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    ...result,
    out: result.stdout.toString(),
    err: result.stderr.toString(),
  };
}

describe("study.ts", () => {
  it("prints a demonstration's report, saying what it cannot claim", () => {
    const result = run("--scenario", "recovery");
    expectSpawnExit(result, 0, "recovery");
    expect(result.out).toContain(
      "demonstration on synthetic rows, not an observation",
    );
    expect(result.out).toContain(
      "It changes no dispatch decision, and it does not show time saved.",
    );
    expect(result.out).toContain("released by a person 3");
    expect(result.out).toContain("What this cannot claim");
  });

  it("calls the queue of a window the rows never observe unknown, never empty", () => {
    const result = run(
      "--scenario",
      "burst",
      "--from",
      "2025-12-01T00:00:00Z",
      "--to",
      "2025-12-02T00:00:00Z",
    );
    expectSpawnExit(result, 0, "unobserved window");
    expect(result.out).toContain("observed 0.0% of the window (unknown)");
    expect(result.out).toContain(
      "the rows observe none of the window, so its queue is unknown, not empty",
    );
    expect(result.out).not.toContain("depth          observed");
  });

  it("reads a log and forge facts from files and prints the study as JSON", () => {
    const dir = mkdtempSync(join(tmpdir(), "review-capacity-"));
    const log = join(dir, "log.jsonl");
    const forge = join(dir, "forge.jsonl");
    const lines = [
      ...heartbeat(T0 - 2 * DAY, T0 - DAY, null),
      ...heartbeat(T0 - DAY, T0 + DAY + HOUR),
      ...need("#3", "parked", T0 + HOUR, T0 + 5 * HOUR),
      ended({
        launch: T0 + 2 * HOUR,
        minutes: 30,
        stage: "rearm",
        target: "PR #7",
      }),
      ended({
        launch: T0 + 3 * HOUR,
        minutes: 30,
        stage: "pickup",
        target: "#4",
      }),
    ];
    writeFileSync(log, `${lines.join("\n")}\n`);
    writeFileSync(
      forge,
      '{"repo":"example/app","number":7,"mergedAt":null,"closedAt":null}\n',
    );
    const result = run(
      "--log",
      log,
      "--forge",
      forge,
      "--from",
      "2026-02-02T00:00:00Z",
      "--to",
      "2026-02-03T00:00:00Z",
      "--json",
    );
    expectSpawnExit(result, 0, "json");
    const parsed = JSON.parse(result.out);
    expect(parsed.source.kind).toBe("observation");
    expect(parsed.window).toEqual({
      from: "2026-02-02T00:00:00.000Z",
      to: "2026-02-03T00:00:00.000Z",
    });
    expect(parsed.study.total.measures.observed.atEnd).toBe(1);
    expect(parsed.study.replay.pickups).toBe(1);
  });

  for (const [label, args] of [
    ["no log and no scenario", []],
    ["an unknown scenario", ["--scenario", "unknown"]],
    ["an unknown option", ["--scenario", "burst", "--fast"]],
    ["a scope that does not exist", ["--scenario", "burst", "--scope", "all"]],
    [
      "a resume depth at the hold depth",
      ["--scenario", "burst", "--hold-depth", "3", "--resume-depth", "3"],
    ],
    [
      "a release with no end",
      ["--scenario", "burst", "--release", "2026-01-05T00:00:00Z"],
    ],
    [
      "a window that ends before it starts",
      [
        "--scenario",
        "burst",
        "--from",
        "2026-01-06T00:00:00Z",
        "--to",
        "2026-01-05T00:00:00Z",
      ],
    ],
    ["a log with no rows", ["--log", import.meta.path]],
  ] as const)
    it(`refuses ${label} with exit 2`, () => {
      const result = run(...args);
      expectSpawnExit(result, 2, label);
      expect(result.err).toContain("usage:");
      expect(result.out).toBe("");
    });
});
