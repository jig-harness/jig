/**
 * A process an Orca terminal host accounts for and reports idle does not hold
 * its worktree for gc; a shell with a running child still does, and without
 * Orca's report the holder check still fails closed.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import { dump } from "../../../../plugin/shared/yaml.ts";
import {
  cleanupFixtures,
  gc,
  idle,
  line,
  setup,
  type Fixture,
} from "./agent-worktree-fixture.ts";

afterAll(cleanupFixtures);

const ORCA_HOST = "node /home/u/.config/orca/orcad-artifacts/v/daemon-entry.js";
const SHELL_PID = 4242;
const SHELL_START = "Tue Nov 3 15:00:00 2026";

interface OrcaState {
  fail?: boolean;
  row?: Record<string, unknown>;
  terminals?: Record<string, unknown>[];
}

/** Configure Orca's command and its fake `worktree ps` and `terminal list` answers. */
function configureOrca(f: Fixture, state: OrcaState = {}): void {
  const command = join(f.root, "bin", "orca");
  writeFileSync(
    join(f.root, "worktree-holder-orca.json"),
    JSON.stringify(state),
  );
  writeFakeProgram(
    command,
    `#!/usr/bin/env bun
import { readFileSync } from "node:fs";
const state = JSON.parse(readFileSync(${JSON.stringify(join(f.root, "worktree-holder-orca.json"))}, "utf8"));
const args = process.argv.slice(2);
if (args[0] === "worktree" && args[1] === "list") {
  console.log(JSON.stringify({ ok: false, error: { code: "repo_not_found", message: "repo_not_found" } }));
  process.exit(1);
}
if (args[0] === "worktree" && args[1] === "ps") {
  if (state.fail) { console.error("orca: unavailable"); process.exit(1); }
  console.log(JSON.stringify({ ok: true, result: {
    worktrees: [state.row],
    totalCount: 1,
    truncated: false,
  }}));
  process.exit(0);
}
if (args[0] === "terminal" && args[1] === "list") {
  const terminals = state.terminals ?? [];
  console.log(JSON.stringify({ ok: true, result: {
    terminals,
    hostScope: { hostIds: ["local"], omittedHostIds: [] },
    totalCount: terminals.length,
    truncated: false,
  }}));
  process.exit(0);
}
console.log(JSON.stringify({ ok: false, error: { code: "unknown_command", message: "unknown_command" } }));
process.exit(1);
`,
  );
  writeFileSync(
    join(f.user, ".jig", "jig.yaml"),
    dump({
      gc: {
        ...f.machine,
        orca: { command },
      },
    }),
  );
}

/** The fake process table: an Orca host, the login shell it started, and any children. */
function processes(
  f: Fixture,
  rows: { pid: number; ppid: number; args: string; stat?: string }[],
): void {
  const output = rows
    .map(
      (row) =>
        `${row.pid} ${row.ppid} ${row.pid} ${SHELL_START} ${row.stat ?? "Ss"} ${row.args}`,
    )
    .join("\n");
  writeFakeProgram(
    join(f.root, "bin", "ps"),
    `#!/bin/sh\ncat <<'ROWS'\n${output}\nROWS\n`,
  );
}

/** The fake `lsof +D` listing `pids` with their working directory in the tree. */
function holders(f: Fixture, pids: number[]): void {
  const listing = pids.map((pid) => `p${pid}\nfcwd\nn${f.tree}\n`).join("");
  writeFakeProgram(
    join(f.root, "bin", "lsof"),
    `#!/usr/bin/env bun\nprocess.stdout.write(${JSON.stringify(listing)});\nprocess.exit(1);\n`,
  );
}

const idleRow = (f: Fixture) => ({
  path: f.tree,
  agents: [],
  liveTerminalCount: 0,
  unverifiableTerminalCount: 0,
});

describe.skipIf(
  skipsOnWindows(
    "git-bash",
    "the fixture remote is served through a shell script as the SSH command, and the remove hook is one",
  ),
)("an idle Orca terminal as a process holder", () => {
  test("an idle Orca login shell does not hold the worktree, and the report names its terminal", () => {
    const f = setup();
    configureOrca(f, {
      row: idleRow(f),
      terminals: [
        { handle: "term_idle", processId: SHELL_PID, worktreePath: f.tree },
      ],
    });
    processes(f, [
      { pid: 10, ppid: 1, args: ORCA_HOST },
      { pid: SHELL_PID, ppid: 10, args: "zsh -l" },
    ]);
    holders(f, [SHELL_PID]);
    idle(f);
    const report = line(gc(f, []));
    expect(report.outcome).toBe("would-collect");
    expect(report.reason).toContain("term_idle");
    expect(report.reason).not.toContain("a process has a working directory");
  }, 60_000);

  test("the same login shell with a running child still holds the worktree", () => {
    const f = setup();
    configureOrca(f, {
      row: {
        ...idleRow(f),
        liveTerminalCount: 1,
      },
    });
    processes(f, [
      { pid: 10, ppid: 1, args: ORCA_HOST },
      { pid: SHELL_PID, ppid: 10, args: "zsh -l" },
      { pid: 5000, ppid: SHELL_PID, args: "sleep 600", stat: "S+" },
    ]);
    holders(f, [SHELL_PID, 5000]);
    idle(f);
    const report = line(gc(f, []));
    expect(report.outcome).toBe("refused");
    expect(report.reason).toContain(
      "a process has a working directory or open file inside the worktree",
    );
  }, 60_000);

  test("without Orca's report the login shell still holds the worktree", () => {
    const f = setup();
    configureOrca(f, { fail: true, row: idleRow(f) });
    processes(f, [
      { pid: 10, ppid: 1, args: ORCA_HOST },
      { pid: SHELL_PID, ppid: 10, args: "zsh -l" },
    ]);
    holders(f, [SHELL_PID]);
    idle(f);
    const report = line(gc(f, []));
    expect(report.outcome).toBe("refused");
    expect(report.reason).toContain(
      "a process has a working directory or open file inside the worktree",
    );
  }, 60_000);
});
