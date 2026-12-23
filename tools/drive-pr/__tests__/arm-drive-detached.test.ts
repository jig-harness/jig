import { expect, it } from "bun:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import {
  expectSpawnExit,
  expectSpawnExited,
} from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import {
  exceptOnWindows,
  skipsOnWindows,
} from "../../../lib/test-helpers/windows-skip.ts";
import { errnoCode } from "../../../plugin/shared/errors.ts";
import { shellQuote } from "../../../plugin/shared/cli.ts";
import type { ArmReport } from "../../../packages/harness/src/skills/drive-pr/lib/arm.ts";
import { appendDirective } from "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox.ts";
import { directiveAcked } from "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox-stop.ts";
import {
  SCRIPTS,
  binDir,
  gitCleanEnv,
  makeScratchRepo,
  useDrivePrSuite,
  writeFixture,
} from "./drive-pr-harness.ts";
import {
  awaitFixtureMarker,
  blockedPassScript,
  DRIVE_PACING_ENV,
  lastLedger,
  pollUntil,
} from "./drive-loop-harness.ts";
import { lockNames, lockRow } from "./state-rows.ts";

useDrivePrSuite();

function signalIfAlive(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (errnoCode(error) !== "ESRCH") throw error;
  }
}

for (const end of ["failure", "stop", "signal"] as const)
  it.skipIf(
    end === "signal" &&
      skipsOnWindows(
        "process-lifecycle",
        "a POSIX signal stops the detached driver",
      ),
  )(
    `a pickup's detached drive books a round and settles a ${end} after the pickup exits`,
    async () => {
      const { dir: tree, head } = makeScratchRepo(`ledger-pickup-arm-${end}`);
      const { dir, stateDir } = writeFixture(
        { head, threads: [{ id: "PRRT_a", path: "a.ts", bot: true }] },
        tree,
      );
      const bin = join(dir, "bin");
      mkdirSync(bin);
      const gate = join(dir, "release-forge");
      const waiting = join(dir, "forge-waiting");
      const passed = join(dir, "first-pass");
      const release = join(dir, "release-pass");
      const mailbox = join(dir, "mailbox");
      const gh = Bun.which("gh", { PATH: binDir });
      expect(gh).not.toBeNull();
      writeFakeProgram(
        join(bin, "gh"),
        `#!/usr/bin/env bun
import { existsSync, writeFileSync } from "node:fs";
const gate = ${JSON.stringify(gate)};
if (process.env.DRIVE_PR_SESSION && !existsSync(gate)) {
  writeFileSync(${JSON.stringify(waiting)}, "");
  const deadline = performance.now() + 60_000;
  while (!existsSync(gate) && performance.now() < deadline) await Bun.sleep(25);
  if (!existsSync(gate)) process.exit(1);
}
const done = Bun.spawnSync([${JSON.stringify(gh)}, ...process.argv.slice(2)], {
  stdin: "inherit", stdout: "inherit", stderr: "inherit",
});
process.exit(done.exitCode ?? 1);
`,
      );
      writeFakeProgram(
        join(bin, "claude"),
        `#!/bin/sh
[ "$1" != --version ] || exit 0
${
  end === "failure"
    ? `[ ! -e ${shellQuote(passed)} ] || exit 3
: > ${shellQuote(passed)}`
    : blockedPassScript(passed, release)
}
`,
      );
      const session = Bun.spawn(
        scriptArgv(
          join(SCRIPTS, "arm-drive.ts"),
          "999",
          "--mode",
          "background",
          "--detach",
          "--max-rounds",
          "2",
        ),
        {
          cwd: tree,
          env: {
            ...gitCleanEnv(),
            ...DRIVE_PACING_ENV,
            DRIVE_PR_LEDGER: "on",
            CLAUDECODE: "1",
            JIG_LAUNCH: "",
            JIG_DISPATCHED_FROM: "",
            PATH: [bin, binDir, process.env.PATH].join(delimiter),
            DRIVE_PR_FIXTURES: dir,
            DRIVE_PR_STATE_DIR: stateDir,
            DRIVE_PR_HANDOFF_DIR: join(dir, "handoff"),
            DRIVE_PR_MAILBOX_DIR: mailbox,
          },
          detached: true,
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      try {
        await expectSpawnExited(session, 0);
        const report = (await new Response(session.stdout).json()) as ArmReport;
        expect(report).toMatchObject({
          status: "armed",
          way: "background",
          drive: { pid: expect.any(Number) },
          launchOutput: join(stateDir, "drive-arm-999.out"),
        });
        const pid = report.drive?.pid;
        assert(typeof pid === "number");
        exceptOnWindows(
          "only POSIX can hang up the pickup's process group",
          () => {
            const group = Bun.spawnSync(
              ["ps", "-o", "pgid=", "-p", String(pid)],
              { stdout: "pipe", stderr: "pipe" },
            );
            expectSpawnExit(group, 0);
            expect(group.stdout.toString().trim()).toBe(String(pid));
            signalIfAlive(-session.pid, "SIGHUP");
          },
        );
        expect(await awaitFixtureMarker(waiting)).toBe(true);
        expect(existsSync(passed)).toBe(false);
        writeFileSync(gate, "");
        expect(await awaitFixtureMarker(passed)).toBe(true);
        const stop =
          end === "stop"
            ? await appendDirective(mailbox, "999", "operator", "stop", {
                generation: 1,
                now: true,
              })
            : null;
        if (end === "signal") process.kill(pid, "SIGTERM");
        expect(
          await pollUntil(() => lockNames(stateDir).length === 0, 1200),
        ).toBe(true);
        const ledger = lastLedger(dir);
        expect(ledger).toMatchObject({
          round: 1,
          driver: { state: "stopped" },
        });
        if (end === "failure") expect(ledger.driver.exit).toBe(1);
        if (stop !== null)
          expect(directiveAcked(mailbox, "999", stop.id)).toBe(true);
      } finally {
        writeFileSync(gate, "");
        writeFileSync(release, "");
        const driver = lockRow(stateDir, "pr-drive-999");
        if (driver !== null) {
          signalIfAlive(driver.pid, "SIGTERM");
          await pollUntil(() => lockNames(stateDir).length === 0, 1200);
        }
      }
    },
    120_000,
  );

it("keeps a local loop's output after its detached launcher exits", async () => {
  const { dir: tree } = makeScratchRepo("local-pickup-arm");
  const { dir, stateDir } = writeFixture({}, tree);
  const gate = join(dir, "let-forge-answer");
  const gh = join(dir, "gh");
  writeFakeProgram(
    gh,
    `#!/usr/bin/env bun
import { existsSync } from "node:fs";
if (process.argv.slice(2, 4).join(" ") !== "repo view") process.exit(2);
const deadline = performance.now() + 30_000;
while (!existsSync(${JSON.stringify(gate)}) && performance.now() < deadline)
  await Bun.sleep(25);
if (!existsSync(${JSON.stringify(gate)})) process.exit(2);
console.error("fixture repo view refused");
process.exit(1);
`,
  );
  const caller = Bun.spawn(
    [process.execPath, join(SCRIPTS, "drive-local.ts"), "999", "--detach"],
    {
      cwd: tree,
      env: {
        ...gitCleanEnv(),
        PATH: [dir, process.env.PATH].join(delimiter),
        DRIVE_PR_STATE_DIR: stateDir,
      },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  try {
    await expectSpawnExited(caller, 0);
    const log = join(stateDir, "drive-arm-999.out");
    expect(await new Response(caller.stdout).json()).toMatchObject({
      pid: expect.any(Number),
      log,
    });
    writeFileSync(gate, "");
    expect(
      await pollUntil(
        () => readFileSync(log, "utf8").includes("fixture repo view refused"),
        400,
      ),
    ).toBe(true);
  } finally {
    writeFileSync(gate, "");
  }
}, 60_000);
