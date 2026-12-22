/**
 * An Orca login shell whose only hold on its worktree is its working
 * directory still holds it for gc, whatever Orca reports: nothing gc reads
 * tells a prompt from a builtin waiting for input. The reason names such
 * shells, so a person can close the idle ones.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import {
  cleanupFixtures,
  idle,
  setup,
  type Fixture,
} from "./agent-worktree-fixture.ts";

afterAll(cleanupFixtures);

const PROOF_MODULE = resolve(
  import.meta.dir,
  "../../../../packages/harness/src/gc/kinds/worktree-proof.ts",
);
const ORCA_HOST = "node /home/u/.config/orca/orcad-artifacts/v/daemon-entry.js";
const SHELL_PID = 4242;

/** An Orca command whose `worktree ps` and `terminal list` answers show nothing at work. */
function quietOrca(f: Fixture, terminalPid: number): string {
  const command = join(f.root, "bin", "orca");
  const result = {
    worktrees: [
      {
        path: f.tree,
        agents: [{ state: "done" }],
        liveTerminalCount: 1,
        unverifiableTerminalCount: 0,
      },
    ],
    terminals: [
      { handle: "term_a", worktreePath: f.tree, processId: terminalPid },
    ],
    hostScope: { hostIds: ["local"], omittedHostIds: [] },
    totalCount: 1,
    truncated: false,
  };
  writeFakeProgram(
    command,
    `#!/bin/sh\ncat <<'ANSWER'\n${JSON.stringify({ ok: true, result })}\nANSWER\n`,
  );
  return command;
}

interface Row {
  pid: number;
  ppid: number;
  args: string;
  stat: string;
}

/** The fake process table `ps` prints. */
function processes(f: Fixture, rows: Row[]): void {
  const table = rows.map(
    ({ pid, ppid, stat, args }) =>
      `${pid} ${ppid} ${pid} Tue Nov 3 15:00:00 2026 ${stat} ${args}\n`,
  );
  const file = join(f.root, "worktree-holder-ps.txt");
  writeFileSync(file, table.join(""));
  writeFakeProgram(
    join(f.root, "bin", "ps"),
    `#!/bin/sh\ncat ${JSON.stringify(file)}\n`,
  );
}

/** The fake `lsof +D` listing `pids` with their working directory in the tree, then `more`. */
function holders(f: Fixture, pids: number[], more = ""): void {
  const file = join(f.root, "worktree-holder-lsof.txt");
  writeFileSync(
    file,
    pids.map((pid) => `p${pid}\nfcwd\nn${f.tree}\n`).join("") + more,
  );
  writeFakeProgram(
    join(f.root, "bin", "lsof"),
    `#!/bin/sh\ncat ${JSON.stringify(file)}\n`,
  );
}

const HOST = { pid: 10, ppid: 1, args: ORCA_HOST, stat: "Ssl" };
/** A shell at its prompt, or one whose `read` builtin waits for input: `ps` shows both like this. */
const SHELL = { pid: SHELL_PID, ppid: 10, args: "zsh -l", stat: "Ss+" };

const HELD =
  "a process has a working directory or open file inside the worktree";

/** Why the proof keeps the Orca worktree, past every idle guard. */
function keptReason(f: Fixture, terminalPid = SHELL_PID): string {
  idle(f);
  const read = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `const { runtimeWorktreeProof } = await import(${JSON.stringify(PROOF_MODULE)});
const orca = ${JSON.stringify(quietOrca(f, terminalPid))};
console.log(JSON.stringify(await runtimeWorktreeProof(${JSON.stringify(f.tree)}, { remote: "origin", base: "main" }, 7, { orca })));`,
    ],
    {
      cwd: f.repo,
      env: f.env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60_000,
    },
  );
  expectSpawnExit(read, 0);
  const proved = JSON.parse(read.stdout.toString());
  expect(proved).toMatchObject({ ok: true, value: { state: "live" } });
  expect(proved.value.reason).toContain(HELD);
  return proved.value.reason;
}

describe.skipIf(
  skipsOnWindows(
    "git-bash",
    "the fixture remote is served through a shell script as the SSH command, and the remove hook is one",
  ),
)("an Orca login shell as a process holder", () => {
  test("a shell that sleeps in its terminal's foreground may be running `read`, so it holds the worktree and is named", () => {
    const f = setup();
    processes(f, [HOST, SHELL]);
    holders(f, [SHELL_PID]);
    const reason = keptReason(f);
    expect(reason).toContain(`Orca login shell PID ${SHELL_PID} (zsh -l)`);
    expect(reason).toContain("close its terminal if it is idle");
  }, 60_000);

  test("one live terminal that is not the shell's does not release the worktree", () => {
    const f = setup();
    processes(f, [HOST, SHELL]);
    holders(f, [SHELL_PID]);
    keptReason(f, SHELL_PID + 1);
  }, 60_000);

  test("every shell is named when several hold the worktree", () => {
    const f = setup();
    const other = SHELL_PID + 1;
    processes(f, [HOST, SHELL, { ...SHELL, pid: other, args: "-bash" }]);
    holders(f, [SHELL_PID, other]);
    expect(keptReason(f)).toContain(
      `Orca login shells PID ${SHELL_PID} (zsh -l), PID ${other} (-bash)`,
    );
  }, 60_000);

  const child = { pid: 5000, ppid: SHELL_PID, args: "make", stat: "S+" };
  test.each<[string, Row[], string]>([
    ["has a child process", [HOST, SHELL, child], ""],
    ["is running", [HOST, { ...SHELL, stat: "Rs+" }], ""],
    ["is in the background", [HOST, { ...SHELL, stat: "Ss" }], ""],
    ["was given a command", [HOST, { ...SHELL, args: "bash -l -c wait" }], ""],
    ["has no Orca host", [{ ...HOST, args: "node server.js" }, SHELL], ""],
    ["holds an open file", [HOST, SHELL], "f3\nn/notes.txt\n"],
  ])(
    "a shell that %s is not named as one to close",
    (_, rows, more) => {
      const f = setup();
      processes(f, rows);
      holders(f, [SHELL_PID], more);
      expect(keptReason(f)).not.toContain("Orca login shell");
    },
    60_000,
  );
});
