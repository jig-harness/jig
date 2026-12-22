/**
 * An idle Orca login shell whose only hold on its worktree is its working
 * directory does not hold it for gc, once the configured Orca's report says
 * the worktree runs nothing else; every other shape of holder, and every
 * reading Orca or lsof leaves in doubt, still keeps the worktree.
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
  hostScope?: Record<string, unknown>;
  /** The process table `ps` prints once `worktree ps` has answered. */
  processesAfterPs?: string;
}

/** Where the fake `lsof` reads its listing and complaint from. */
const lsofState = (f: Fixture) => join(f.root, "worktree-holder-lsof.json");

/** Where the fake `ps` reads its process table from. */
const psState = (f: Fixture) => join(f.root, "worktree-holder-ps.txt");

/** Configure Orca's command and its fake `worktree ps` and `terminal list` answers. */
function configureOrca(
  f: Fixture,
  state: OrcaState = {},
  configured = true,
): void {
  const command = join(f.root, "bin", "orca");
  writeFileSync(
    join(f.root, "worktree-holder-orca.json"),
    JSON.stringify(state),
  );
  writeFakeProgram(
    command,
    `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
const state = JSON.parse(readFileSync(${JSON.stringify(join(f.root, "worktree-holder-orca.json"))}, "utf8"));
const hostScope = state.hostScope ?? { hostIds: ["local"], omittedHostIds: [] };
const args = process.argv.slice(2);
if (args[0] === "worktree" && args[1] === "list") {
  console.log(JSON.stringify({ ok: false, error: { code: "repo_not_found", message: "repo_not_found" } }));
  process.exit(1);
}
if (args[0] === "worktree" && args[1] === "ps") {
  if (state.fail) { console.error("orca: unavailable"); process.exit(1); }
  if (state.processesAfterPs !== undefined)
    writeFileSync(${JSON.stringify(psState(f))}, state.processesAfterPs);
  console.log(JSON.stringify({ ok: true, result: {
    worktrees: [state.row],
    hostScope,
    totalCount: 1,
    truncated: false,
  }}));
  process.exit(0);
}
if (args[0] === "terminal" && args[1] === "list") {
  const terminals = state.terminals ?? [];
  console.log(JSON.stringify({ ok: true, result: {
    terminals,
    hostScope,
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
      gc: configured ? { ...f.machine, orca: { command } } : { ...f.machine },
    }),
  );
}

/** The fake process table: an Orca host, the login shell it started, and any children. */
function processes(f: Fixture, rows: Row[]): void {
  writeFileSync(psState(f), table(rows));
  writeFakeProgram(
    join(f.root, "bin", "ps"),
    `#!/bin/sh\ncat ${JSON.stringify(psState(f))}\n`,
  );
}

interface Row {
  pid: number;
  ppid: number;
  args: string;
  stat?: string;
}

/** The `ps` output for `rows`. */
const table = (rows: Row[]): string =>
  `${rows
    .map(
      (row) =>
        `${row.pid} ${row.ppid} ${row.pid} ${SHELL_START} ${row.stat ?? "Ss"} ${row.args}`,
    )
    .join("\n")}\n`;

/** An `lsof -F pfn` listing of `pids` with their working directory in the tree. */
const cwdListing = (f: Fixture, pids: number[]): string =>
  pids.map((pid) => `p${pid}\nfcwd\nn${f.tree}\n`).join("");

/** The fake `lsof +D` printing `listing`, and `stderr` when given. */
function lsof(f: Fixture, listing: string, stderr = ""): void {
  writeFileSync(lsofState(f), JSON.stringify({ listing, stderr }));
  writeFakeProgram(
    join(f.root, "bin", "lsof"),
    `#!/usr/bin/env bun
import { readFileSync } from "node:fs";
const state = JSON.parse(readFileSync(${JSON.stringify(lsofState(f))}, "utf8"));
process.stdout.write(state.listing);
process.stderr.write(state.stderr);
process.exit(state.listing === "" ? 1 : 0);
`,
  );
}

/** The fake `lsof +D` listing `pids` with their working directory in the tree. */
function holders(f: Fixture, pids: number[]): void {
  lsof(f, cwdListing(f, pids));
}

/** Orca 1.4.312's report for a worktree whose one terminal is attached and idle. */
const idleRow = (f: Fixture) => ({
  path: f.tree,
  agents: [{ state: "done" }],
  liveTerminalCount: 1,
  unverifiableTerminalCount: 0,
});

/** Orca 1.4.312's terminal list entry: a handle and the worktree, no process id. */
const idleTerminal = (f: Fixture) => ({
  handle: "term_idle",
  worktreePath: f.tree,
});

const HOST = { pid: 10, ppid: 1, args: ORCA_HOST };
const SHELL = { pid: SHELL_PID, ppid: 10, args: "zsh -l", stat: "Ss+" };

const HELD =
  "a process has a working directory or open file inside the worktree";

function expectKept(f: Fixture): void {
  idle(f);
  const report = line(gc(f, []));
  expect(report.outcome).toBe("refused");
}

describe.skipIf(
  skipsOnWindows(
    "git-bash",
    "the fixture remote is served through a shell script as the SSH command, and the remove hook is one",
  ),
)("an idle Orca terminal as a process holder", () => {
  test("an idle Orca login shell does not hold the worktree, and the report names its terminal", () => {
    const f = setup();
    configureOrca(f, { row: idleRow(f), terminals: [idleTerminal(f)] });
    processes(f, [HOST, SHELL]);
    holders(f, [SHELL_PID]);
    idle(f);
    const report = line(gc(f, []));
    expect(report.outcome).toBe("would-collect");
    expect(report.reason).toContain(`terminal term_idle (PID ${SHELL_PID})`);
    expect(report.reason).not.toContain(HELD);
  }, 60_000);

  test("a login shell with a child lsof does not list still holds the worktree", () => {
    const f = setup();
    configureOrca(f, { row: idleRow(f), terminals: [idleTerminal(f)] });
    processes(f, [
      HOST,
      SHELL,
      { pid: 5000, ppid: SHELL_PID, args: "sleep 600", stat: "S+" },
    ]);
    holders(f, [SHELL_PID]);
    expectKept(f);
  }, 60_000);

  test("a login shell running a builtin loop still holds the worktree", () => {
    const f = setup();
    configureOrca(f, { row: idleRow(f), terminals: [idleTerminal(f)] });
    processes(f, [HOST, { ...SHELL, stat: "Rs+" }]);
    holders(f, [SHELL_PID]);
    expectKept(f);
  }, 60_000);

  test("a login shell given a command still holds the worktree", () => {
    const f = setup();
    configureOrca(f, { row: idleRow(f), terminals: [idleTerminal(f)] });
    processes(f, [HOST, { ...SHELL, args: "bash -l -c while:;do:;done" }]);
    holders(f, [SHELL_PID]);
    expectKept(f);
  }, 60_000);

  test("a login shell with a file open in the worktree still holds it", () => {
    const f = setup();
    configureOrca(f, { row: idleRow(f), terminals: [idleTerminal(f)] });
    processes(f, [HOST, SHELL]);
    lsof(
      f,
      `p${SHELL_PID}\nfcwd\nn${f.tree}\nf3\nn${join(f.tree, "notes.txt")}\n`,
    );
    expectKept(f);
  }, 60_000);

  test("an lsof complaint that could hide another holder keeps the worktree", () => {
    const f = setup();
    configureOrca(f, { row: idleRow(f), terminals: [idleTerminal(f)] });
    processes(f, [HOST, SHELL]);
    lsof(
      f,
      cwdListing(f, [SHELL_PID]),
      `lsof: WARNING: can't stat() fuse file system ${join(f.tree, "mnt")}\n`,
    );
    expectKept(f);
  }, 60_000);

  test("more live terminals than idle shells keep the worktree", () => {
    const f = setup();
    configureOrca(f, {
      row: { ...idleRow(f), liveTerminalCount: 2 },
      terminals: [idleTerminal(f)],
    });
    processes(f, [HOST, SHELL]);
    holders(f, [SHELL_PID]);
    expectKept(f);
  }, 60_000);

  test("a report that omits a host keeps the worktree", () => {
    const f = setup();
    configureOrca(f, {
      row: idleRow(f),
      terminals: [idleTerminal(f)],
      hostScope: { hostIds: ["local"], omittedHostIds: ["remote"] },
    });
    processes(f, [HOST, SHELL]);
    holders(f, [SHELL_PID]);
    expectKept(f);
  }, 60_000);

  test("without Orca's report the login shell still holds the worktree", () => {
    const f = setup();
    configureOrca(f, { fail: true, row: idleRow(f) });
    processes(f, [HOST, SHELL]);
    holders(f, [SHELL_PID]);
    expectKept(f);
  }, 60_000);

  test("an Orca found on PATH but not configured for gc clears no holder", () => {
    const f = setup();
    configureOrca(f, { row: idleRow(f), terminals: [idleTerminal(f)] }, false);
    processes(f, [HOST, SHELL]);
    holders(f, [SHELL_PID]);
    expectKept(f);
  }, 60_000);

  test("a shell that starts a command while Orca answers keeps the worktree", () => {
    const f = setup();
    configureOrca(f, {
      row: idleRow(f),
      terminals: [idleTerminal(f)],
      processesAfterPs: table([
        HOST,
        { ...SHELL, stat: "Ss" },
        { pid: 5000, ppid: SHELL_PID, args: "make", stat: "S+" },
      ]),
    });
    processes(f, [HOST, SHELL]);
    holders(f, [SHELL_PID]);
    expectKept(f);
  }, 60_000);

  test("each idle shell a terminal does not name is named by its pid", () => {
    const f = setup();
    const other = SHELL_PID + 1;
    configureOrca(f, {
      row: { ...idleRow(f), liveTerminalCount: 2 },
      terminals: [
        { handle: "term_named", processId: SHELL_PID, worktreePath: f.tree },
      ],
    });
    processes(f, [HOST, SHELL, { ...SHELL, pid: other }]);
    holders(f, [SHELL_PID, other]);
    idle(f);
    const report = line(gc(f, []));
    expect(report.outcome).toBe("would-collect");
    expect(report.reason).toContain(`terminal term_named (PID ${SHELL_PID})`);
    expect(report.reason).toContain(`process ${other} (zsh -l)`);
  }, 60_000);
});
