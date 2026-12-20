import { describe, expect, it } from "bun:test";
import {
  captureProcessTree,
  signalIdentityTargets,
  identityTargetsGone,
} from "../../../plugin/shared/process-tree.ts";
import {
  processTable,
  type ProcessRow,
} from "../../../plugin/shared/process-table.ts";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { byPlatform } from "../../../lib/test-helpers/windows-skip.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import {
  appendDirective,
  outboxRecordsForPr,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox.ts";
import { immediateStop } from "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox-stop.ts";
import {
  binDir,
  SCRIPTS,
  useDrivePrSuite,
  writeFixture,
  scratchClean,
  gitCleanEnv,
} from "./drive-pr-harness.ts";
import { lockDirs, lockHeld, scratchLockName } from "./drive-loop-harness.ts";

useDrivePrSuite();

/** The driver acknowledgements in `mailbox`'s outbox for PR 999, as [directive id, generation]. */
function acks(mailbox: string): Array<[string, number | undefined]> {
  const out = outboxRecordsForPr(mailbox, "999");
  if (!out.ok) throw new Error(out.why);
  return out.records
    .filter((r) => r.status === "ack")
    .map((r) => [r.id, r.generation]);
}

describe("cooperative driver stop", () => {
  it("addresses one driver generation, so an older stop cannot stop a successor", async () => {
    const mailbox = mkdtempSync(join(tmpdir(), "drive-stop-address-"));
    const stop = await appendDirective(mailbox, "999", "test", "stop", {
      generation: 4,
      now: true,
    });
    expect(immediateStop(mailbox, "999", 4)).toBe(stop.id);
    expect(immediateStop(mailbox, "999", 5)).toBeNull();
    expect(immediateStop(mailbox, "998", 4)).toBeNull();
  });

  it("cooperative stop waits for idle-driver helper cancellation before releasing resources", async () => {
    const { dir, stateDir } = writeFixture({ threads: [] });
    const released = join(dir, "released");
    const helperPid = join(dir, "helper-pid");
    const cancelled = join(dir, "cancelled");
    const mutation = join(dir, "next-mutation");
    const cleanupModule = new URL(
      "../../../plugin/shared/cleanup.ts",
      import.meta.url,
    ).href;
    const driveModule = new URL(
      "../../../packages/harness/src/skills/drive-pr/drive.ts",
      import.meta.url,
    ).href;
    const mailboxModule = new URL(
      "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox.ts",
      import.meta.url,
    ).href;
    const mailbox = join(dir, "mailbox");
    const script = `
      import {writeFileSync,existsSync} from 'node:fs';
      import {registerCleanup,registerSignalHandler} from ${JSON.stringify(cleanupModule)};
      import {installStopControls,finishDriverPassRegistrations} from ${JSON.stringify(driveModule)};
      import {appendDirective} from ${JSON.stringify(mailboxModule)};
      const child=Bun.spawn([process.execPath,'-e','setInterval(()=>{},1000)',${JSON.stringify(helperPid)}],{stdout:'ignore',stderr:'ignore'});
      writeFileSync(${JSON.stringify(helperPid)},String(child.pid));
      registerCleanup(()=>writeFileSync(${JSON.stringify(released)},existsSync(${JSON.stringify(cancelled)})?'cancelled':'early'));
      registerSignalHandler(async()=>{
        await new Promise(resolve=>setTimeout(resolve,300));
        child.kill();await child.exited;
        writeFileSync(${JSON.stringify(cancelled)},'done');
      });
      installStopControls([{stateDir:${JSON.stringify(stateDir)},name:'pr-drive-999',what:'fixture',nonce:'acquisition'}],undefined,{dir:${JSON.stringify(mailbox)},pr:'999',generation:1});
      void (async()=>{
        await new Promise(resolve=>registerSignalHandler(()=>resolve()));
        await finishDriverPassRegistrations([]);
        writeFileSync(${JSON.stringify(mutation)},'advanced');
      })();
      await appendDirective(${JSON.stringify(mailbox)},'999','test','stop',{generation:1,now:true});
      setInterval(()=>{},1000);
    `;
    const proc = Bun.spawn([process.execPath, "-e", script], {
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      const [exitCode, stdout, stderr] = await Promise.all([
        proc.exited,
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
      ]);
      expectSpawnExit({ exitCode, stdout, stderr }, 143);
      expect(readFileSync(released, "utf8")).toBe("cancelled");
      expect(existsSync(cancelled)).toBe(true);
      expect(existsSync(mutation)).toBe(false);
      expect(acks(mailbox).map(([, generation]) => generation)).toEqual([1]);
    } finally {
      if (existsSync(helperPid)) {
        const targets = await captureProcessTree(
          Number(readFileSync(helperPid, "utf8")),
        );
        if (targets?.[0]?.args.includes(helperPid))
          await signalIdentityTargets(targets, "SIGKILL");
      }
      proc.kill();
      await proc.exited;
    }
  }, 60000);

  it("--stop cancels an active pass and releases its driver's locks, and the driver acknowledges it", async () => {
    const { dir, stateDir } = writeFixture(
      { threads: [{ id: "PRRT_stop", path: "a.ts", bot: true }] },
      scratchClean.dir,
    );
    const { worktree, pr } = lockDirs(dir, stateDir, await scratchLockName());
    const marker = join(dir, "running-pass");
    const pass = `import {writeFileSync} from 'node:fs'; writeFileSync(${JSON.stringify(marker)}, String(process.pid)); setInterval(() => {}, 1000);`;
    const env = {
      ...gitCleanEnv(),
      PATH: `${binDir}${delimiter}${process.env.PATH}`,
      DRIVE_PR_FIXTURES: dir,
      // This process-lifecycle fixture has no mirrored ledger; publication is covered by ledger-stop.test.ts.
      DRIVE_PR_LEDGER: "off",
      // Scratch fixture repo has no origin fetch URL and synthetic HEAD tokens.
      DRIVE_PR_CHURN_ROUNDS: "0",
      DRIVE_PR_STATE_DIR: stateDir,
      DRIVE_PR_HANDOFF_DIR: join(dir, "handoff"),
      DRIVE_PR_MAILBOX_DIR: join(dir, "mailbox"),
      NODE_ENV: "test",
    };
    const driver = Bun.spawn(
      [
        process.execPath,
        "--preload",
        join(import.meta.dir, "fixtures", "stop-diagnostics.ts"),
        ...scriptArgv(
          join(SCRIPTS, "drive.ts"),
          "999",
          "--no-head-sync",
          "--max-rounds",
          "1",
          "--",
          process.execPath,
          "-e",
          pass,
          "999",
        ).filter((arg, index) => index !== 0 || arg !== process.execPath),
      ],
      { cwd: scratchClean.dir, env, stdout: "pipe", stderr: "pipe" },
    );
    const output = Promise.all([
      new Response(driver.stdout).text(),
      new Response(driver.stderr).text(),
    ]);
    let captured: ProcessRow[] | null = null;
    try {
      const readinessMs = Number(
        byPlatform(
          "Native Windows launches the driver and its CLI helpers before starting the pass",
          { windows: "45000", posix: "15000" },
        ),
      );
      const readyUntil = Date.now() + readinessMs;
      while (
        !existsSync(marker) &&
        driver.exitCode === null &&
        Date.now() < readyUntil
      )
        await Bun.sleep(25);
      if (driver.exitCode !== null) {
        const [stdout, stderr] = await output;
        expectSpawnExit(
          { exitCode: driver.exitCode, stdout, stderr },
          143,
          "driver exited before pass started",
        );
      }
      const driverLog = join(stateDir, "drive-pr-999.log");
      expect(
        existsSync(marker),
        `pass did not start within ${readinessMs}ms; driver exit=${String(driver.exitCode)}\n${existsSync(driverLog) ? readFileSync(driverLog, "utf8") : "driver log not created"}`,
      ).toBe(true);
      const captureOwned = () =>
        captureProcessTree(driver.pid, () =>
          processTable(
            Math.max(0.001, Math.min(5, (readyUntil - Date.now()) / 1000)),
          ),
        );
      captured = await captureOwned();
      while (captured === null && Date.now() < readyUntil) {
        await Bun.sleep(50);
        captured = await captureOwned();
      }
      expect(
        captured,
        `driver process tree remained unreadable before the startup deadline; driver exit=${String(driver.exitCode)}\n${readFileSync(driverLog, "utf8")}`,
      ).not.toBeNull();
      if (captured === null) return;
      expect(lockHeld(pr)).toBe(true);
      const stop = Bun.spawn(
        scriptArgv(join(SCRIPTS, "drives.ts"), "--stop", "999"),
        { cwd: scratchClean.dir, env, stdout: "pipe", stderr: "pipe" },
      );
      const [stopOut, stopErr, stopCode] = await Promise.all([
        new Response(stop.stdout).text(),
        new Response(stop.stderr).text(),
        stop.exited,
      ]);
      expectSpawnExit(
        {
          exitCode: stopCode,
          stdout: stopOut,
          stderr: `${stopErr}\ndriver exit at operator completion: ${String(driver.exitCode)}\n--- driver log ---\n${readFileSync(join(stateDir, "drive-pr-999.log"), "utf8")}`,
        },
        0,
      );
      expect(stopOut).toContain("requested stop");
      const code = await driver.exited;
      const [stdout, stderr] = await output;
      expectSpawnExit({ exitCode: code, stdout, stderr }, 143);
      expect(stderr).toContain("received stop request");
      const generation = Number(/driver generation (\d+)/.exec(stderr)?.[1]);
      expect(acks(join(dir, "mailbox")).map(([, g]) => g)).toEqual([
        generation,
      ]);
      expect(lockHeld(worktree)).toBe(false);
      expect(lockHeld(pr)).toBe(false);
      expect(await identityTargetsGone(captured)).toBe(true);
    } finally {
      if (driver.exitCode === null) {
        const cleanupTargets =
          captured ?? (await captureProcessTree(driver.pid));
        if (cleanupTargets !== null)
          await signalIdentityTargets(cleanupTargets, "SIGKILL");
        else driver.kill();
      }
      await driver.exited;
      await output;
    }
  }, 120000);
});
