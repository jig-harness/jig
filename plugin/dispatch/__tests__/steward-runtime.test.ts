import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  utimesSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { settleUnreported } from "../lib/end-report.ts";
import { type LaunchRecord, writeRecord } from "../lib/launches.ts";
import { stewardPassArgv } from "../lib/session.ts";
import { keepStewardRun } from "../lib/steward.ts";
import { closeStateDb, stateDb } from "../lib/state.ts";
import {
  keepStewardRuntime,
  missingImports,
  reclaimAbandonedRuntimes,
  releaseStewardRuntime,
} from "../lib/steward-runtime.ts";

const record: LaunchRecord = {
  version: 1,
  id: "20261110T000000Z-00000000",
  token: "0".repeat(32),
  action: "steward",
  repo: "owner/repo",
  repoPath: "/repo",
  account: "test",
  configDir: "/test",
  vendor: "codex",
  wallBackoffMs: 0,
  replaces: null,
  facts: "",
  createdAt: "2026-11-10T00:00:00Z",
  workspace: null,
  attempts: [],
  sessionId: null,
  pr: null,
  item: null,
  agentId: null,
  model: null,
  effort: null,
  released: false,
  command: null,
  marker: null,
};

function copyRuntime(source?: string, parent?: string): string {
  const result = keepStewardRuntime(source, parent);
  if (!result.ok) throw new Error(result.failure.reason);
  return result.value;
}

test("a steward reads and submits after its vendor cache copy disappears", () => {
  const home = mkdtempSync(join(tmpdir(), "steward-test-"));
  const state = join(home, ".local", "state", "jig", "dispatch");
  const installed = copyRuntime();
  const runtime = copyRuntime(installed);
  try {
    writeRecord(record, state);
    keepStewardRun(
      record.id,
      {
        version: 1,
        repo: record.repo,
        drives: [],
        needs: [],
        queue: [],
        passes: [],
        failures: [],
        load: null,
      },
      Date.now(),
      state,
    );

    const skill = join(runtime, "skills", "steward", "SKILL.md");
    const prompt = stewardPassArgv(record, [], runtime).at(-1);
    expect(prompt).toContain(skill);
    expect(prompt).toContain(join(runtime, "jig.ts"));
    expect(readFileSync(skill, "utf8")).toContain("Read the digest");
    const config = "dispatch/bunfig.toml";
    const script = "skills/steward/scripts/steward.ts";
    const command = (root: string, verb: string, ...args: string[]) =>
      Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          `--config=${join(root, config)}`,
          join(root, script),
          verb,
          record.id,
          record.token,
          ...args,
        ],
        { env: { ...process.env, HOME: home }, stdout: "pipe", stderr: "pipe" },
      );

    renameSync(installed, join(home, "removed-cache"));
    expectSpawnExit(command(installed, "read"), 1, "old cache path");
    const read = command(runtime, "read");
    expectSpawnExit(read, 0, "read pinned digest");
    expect(JSON.parse(read.stdout.toString()).repo).toBe(record.repo);
    const input = join(home, "records.json");
    writeFileSync(input, "[]");
    const submit = command(runtime, "submit", "--input", input);
    expectSpawnExit(submit, 0, "submit from pinned runtime");
    expect(JSON.parse(submit.stdout.toString())).toEqual({ submitted: true });
  } finally {
    releaseStewardRuntime(installed);
    releaseStewardRuntime(runtime);
    closeStateDb(state);
    rmSync(home, { recursive: true, force: true });
  }
  expect(existsSync(runtime)).toBe(false);
});

test.each([
  ["an empty .git directory", (path: string) => mkdirSync(path)],
  [
    "a .git file",
    (path: string) => writeFileSync(path, "gitdir: /elsewhere\n"),
  ],
])(
  "a copy pinned beside %s is an installed release, not a source checkout",
  (_, plant) => {
    const parent = mkdtempSync(join(tmpdir(), "steward-git-parent-"));
    const home = mkdtempSync(join(tmpdir(), "steward-git-home-"));
    const state = join(home, ".local", "state", "jig", "dispatch");
    plant(join(parent, ".git"));
    const runtime = copyRuntime(undefined, parent);
    try {
      expect(dirname(runtime)).toBe(parent);
      // The copy's guard, asked about the given home's live state, must not
      // take the copy for a development checkout.
      const module = Bun.pathToFileURL(
        join(runtime, "shared", "records", "source.ts"),
      ).href;
      const guard = Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          "--eval",
          `const { sourceDatabaseRefusal } = await import(${JSON.stringify(module)});
          console.log(JSON.stringify(sourceDatabaseRefusal(${JSON.stringify(join(state, "state.sqlite"))}, ${JSON.stringify(home)})));`,
        ],
        { stdout: "pipe", stderr: "pipe", timeout: 10000 },
      );
      expectSpawnExit(guard, 0, "copy's development-state guard");
      expect(guard.stdout.toString().trim()).toBe("null");

      // The pinned copy then reads and submits end to end. Its scripts check
      // the operating-system user's home, not this one, so the guard call
      // above is what holds the copy beside a stray .git to the rule.
      writeRecord(record, state);
      keepStewardRun(
        record.id,
        {
          version: 1,
          repo: record.repo,
          drives: [],
          needs: [],
          queue: [],
          passes: [],
          failures: [],
          load: null,
        },
        Date.now(),
        state,
      );
      const command = (verb: string, ...args: string[]) =>
        Bun.spawnSync(
          [
            process.execPath,
            "--no-env-file",
            `--config=${join(runtime, "dispatch", "bunfig.toml")}`,
            join(runtime, "skills", "steward", "scripts", "steward.ts"),
            verb,
            record.id,
            record.token,
            ...args,
          ],
          {
            env: { ...process.env, HOME: home },
            stdout: "pipe",
            stderr: "pipe",
          },
        );
      const read = command("read");
      expectSpawnExit(read, 0, "read beside a stray .git");
      expect(JSON.parse(read.stdout.toString()).repo).toBe(record.repo);
      const input = join(home, "records.json");
      writeFileSync(input, "[]");
      const submit = command("submit", "--input", input);
      expectSpawnExit(submit, 0, "submit beside a stray .git");
      expect(JSON.parse(submit.stdout.toString())).toEqual({ submitted: true });
    } finally {
      releaseStewardRuntime(runtime);
      closeStateDb(state);
      rmSync(home, { recursive: true, force: true });
      rmSync(parent, { recursive: true, force: true });
    }
  },
);

test("a missing installed configuration is recorded as a failed steward run", () => {
  const installed = copyRuntime();
  const state = mkdtempSync(join(tmpdir(), "steward-state-"));
  try {
    writeRecord(record, state);
    rmSync(join(installed, "dispatch", "bunfig.toml"));
    const missing = keepStewardRuntime(installed);
    if (missing.ok) releaseStewardRuntime(missing.value);
    expect(missing.ok).toBe(false);
    if (missing.ok) return;
    settleUnreported(
      record,
      { code: 2, signal: null, output: missing.failure.reason },
      null,
      state,
    );
    const stored = stateDb(state)
      .query("SELECT report, result FROM launches WHERE id = ?")
      .get(record.id) as { report: string; result: string | null };
    expect(stored.result).toBeNull();
    expect(stored.report).toContain('"cause":"environment"');
    expect(stored.report).toContain("installation failed");
    expect(stored.report).toContain("submitted no records");
  } finally {
    releaseStewardRuntime(installed);
    closeStateDb(state);
    rmSync(state, { recursive: true, force: true });
  }
});

test("a copy missing a file an entry imports fails the installation", () => {
  const installed = copyRuntime();
  try {
    rmSync(join(installed, "shared", "cli.ts"));
    expect(
      missingImports(installed, ["skills/steward/scripts/steward.ts"]),
    ).toContain(join("shared", "cli.ts"));
    const missing = keepStewardRuntime(installed);
    if (missing.ok) releaseStewardRuntime(missing.value);
    expect(missing.ok).toBe(false);
  } finally {
    releaseStewardRuntime(installed);
  }
});

test("an old copy whose owner is gone is reclaimed, a live or young one is kept", () => {
  const parent = mkdtempSync(join(tmpdir(), "steward-parent-"));
  try {
    const old = new Date(Date.now() - 48 * 3600 * 1000);
    const make = (name: string, aged: boolean) => {
      const path = join(parent, name);
      mkdirSync(path);
      if (aged) utimesSync(path, old, old);
      return path;
    };
    const dead = make("jig-steward-2147483646-abc", true);
    const young = make("jig-steward-2147483646-def", false);
    const live = make(`jig-steward-${process.pid}-ghi`, true);
    reclaimAbandonedRuntimes(parent);
    expect(existsSync(dead)).toBe(false);
    expect(existsSync(young)).toBe(true);
    expect(existsSync(live)).toBe(true);
  } finally {
    rmSync(parent, { recursive: true, force: true });
  }
});
