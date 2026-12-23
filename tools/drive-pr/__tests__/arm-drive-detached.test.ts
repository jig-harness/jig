import { expect, it } from "bun:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
import {
  leaseRefsFor,
  readLease,
  readTreeLease,
  treeLeaseRef,
  writeLease,
} from "../../../packages/harness/src/skills/drive-pr/lib/state/lease.ts";
import { immediateStop } from "../../../packages/harness/src/skills/drive-pr/lib/state/mailbox-stop.ts";
import { errnoCode } from "../../../plugin/shared/errors.ts";
import { captureIdentity, isAlive } from "../../../plugin/shared/liveness.ts";
import { shellQuote } from "../../../plugin/shared/cli.ts";
import { OUTPUT_MAX_BYTES } from "../../../packages/harness/src/skills/drive-pr/lib/detached-output.ts";
import type { LocalLaunch } from "../../../packages/harness/src/skills/drive-pr/lib/local/detach.ts";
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
  awaitFixturePid,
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

/** The running drive cuts its console file once a pass has written past the bound. */
async function expectOutputCut(stateDir: string): Promise<void> {
  const log = join(stateDir, "drive-arm-999.out");
  appendFileSync(log, `${"x".repeat(OUTPUT_MAX_BYTES)}\n`);
  expect(
    await pollUntil(() => statSync(log).size < OUTPUT_MAX_BYTES, 1200),
  ).toBe(true);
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
        if (end === "stop") await expectOutputCut(stateDir);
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

/** Start `drive-local.ts 999 --detach` against a scripted `gh`, beside the fixture's own. */
function localLaunch(
  name: string,
  gh: (real: string, head: string) => string,
  options: { agent?: (dir: string) => string; stopGrace?: string } = {},
) {
  const { dir: tree, head } = makeScratchRepo(name);
  const { dir, stateDir } = writeFixture({ head }, tree);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const real = Bun.which("gh", { PATH: binDir });
  assert(real !== null);
  writeFakeProgram(join(bin, "gh"), `#!/usr/bin/env bun\n${gh(real, head)}`);
  if (options.agent !== undefined)
    writeFakeProgram(join(bin, "claude"), options.agent(dir));
  const env = {
    ...gitCleanEnv(),
    ...DRIVE_PACING_ENV,
    DRIVE_PR_LEDGER: "on",
    DRIVE_PR_LOCAL_POLL_SEC: "1",
    DRIVE_PR_ARM_CONFIRM_SEC: "45",
    ...(options.stopGrace === undefined
      ? {}
      : { DRIVE_PR_STOP_GRACE_SEC: options.stopGrace }),
    PATH: [bin, binDir, process.env.PATH].join(delimiter),
    DRIVE_PR_FIXTURES: dir,
    DRIVE_PR_STATE_DIR: stateDir,
    DRIVE_PR_MAILBOX_DIR: join(dir, "mailbox"),
  };
  const start = (script: string, ...args: string[]) =>
    startWith(env, script, args);
  const startWith = (env: NodeJS.ProcessEnv, script: string, args: string[]) =>
    Bun.spawn([process.execPath, join(SCRIPTS, script), ...args], {
      cwd: tree,
      env,
      stdout: "pipe",
      stderr: "pipe",
    });
  return {
    dir,
    stateDir,
    start,
    launch: (confirmSec = env.DRIVE_PR_ARM_CONFIRM_SEC) =>
      startWith(
        { ...env, DRIVE_PR_ARM_CONFIRM_SEC: confirmSec },
        "drive-local.ts",
        ["999", "--detach"],
      ),
  };
}

function localForge(
  real: string,
  head: string,
  mode: "waiting" | "refuse-ledger" | "round" = "waiting",
): string {
  return `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const has = (part) => args.some((a) => a.includes(part));
if (${mode === "refuse-ledger"} && args.includes("--input") && has("issues/")) {
  const dir = process.env.DRIVE_PR_FIXTURES;
  writeFileSync(join(dir, "ledger-write-started"), "");
  const release = join(dir, "release-ledger");
  const deadline = performance.now() + 10_000;
  while (!existsSync(release) && performance.now() < deadline) await Bun.sleep(25);
  console.error("fixture ledger ownership refused");
  process.exit(1);
}
if (args[0] === "repo") console.log("example-org/example-repo");
else if (has("statusCheckRollup,title"))
  console.log(JSON.stringify({
    state: "OPEN", headRefOid: "${head}", baseRefOid: "${"b".repeat(40)}",
    baseRefName: "main", headRefName: "feature", mergeable: "MERGEABLE",
    statusCheckRollup: [${
      mode === "round"
        ? '{ __typename: "CheckRun", name: "unit", status: "COMPLETED", conclusion: "FAILURE" }'
        : '{ __typename: "CheckRun", name: "unit", status: "QUEUED", conclusion: "" }'
    }],
    title: "fixture",
  }));
else if (has("reviewThreads(first:100)"))
  console.log(JSON.stringify({ data: { repository: { pullRequest: {
    reviewThreads: { pageInfo: { hasNextPage: false }, nodes: [] } } } } }));
else {
  const done = Bun.spawnSync([${JSON.stringify(real)}, ...args], {
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
  });
  process.exit(done.exitCode ?? 1);
}
`;
}

/** The raw PR lease survives expiry and is still present when a process is killed abruptly. */
function localLease(stateDir: string) {
  const ref = leaseRefsFor(stateDir, "999")[0];
  assert(ref !== undefined);
  const lease = readLease(ref);
  assert(lease !== null);
  return { ref, lease };
}

it("arms a detached local loop once it is admitted, and drives.ts --stop ends it", async () => {
  const { dir, stateDir, start, launch } = localLaunch(
    "local-pickup-stop",
    localForge,
  );
  let pid = 0;
  try {
    const caller = launch();
    await expectSpawnExited(caller, 0);
    const report = (await new Response(caller.stdout).json()) as LocalLaunch;
    expect(report).toMatchObject({
      status: "armed",
      pid: expect.any(Number),
      log: join(stateDir, "drive-arm-999.out"),
    });
    pid = report.pid as number;

    await expectOutputCut(stateDir);

    const again = launch();
    await expectSpawnExited(again, 0);
    expect(await new Response(again.stdout).json()).toMatchObject({
      status: "already-live",
      pid,
    });

    const other = start(
      "drives.ts",
      "--stop",
      "999",
      "--expect-started",
      "2020-01-01T00:00:00.000Z",
    );
    await expectSpawnExited(other, 3);

    const stop = start("drives.ts", "--stop", "999");
    await expectSpawnExited(stop, 0);
    expect(await new Response(stop.stdout).text()).toContain(
      `stopped: local loop pid ${pid}`,
    );
    const log = readFileSync(join(stateDir, "drive-arm-999.out"), "utf8");
    expect(log).toContain("MAILBOX_STOPPED (exit 18)");
    expect(lastLedger(dir)).toMatchObject({
      driver: { state: "stopped", exit: 18 },
    });
  } finally {
    if (pid !== 0) signalIfAlive(pid, "SIGTERM");
  }
}, 120_000);

it("reports a detached local loop that ends before it is admitted", async () => {
  const { stateDir, launch } = localLaunch(
    "local-pickup-refused",
    () => `
console.error("fixture repo view refused");
process.exit(1);
`,
  );
  const caller = launch();
  await expectSpawnExited(caller, 1);
  const report = (await new Response(caller.stdout).json()) as LocalLaunch;
  expect(report).toMatchObject({
    status: "failed",
    log: join(stateDir, "drive-arm-999.out"),
  });
  expect(report.tail.join("\n")).toContain("fixture repo view refused");
}, 60_000);

it("reports refusal when the first ledger ownership write fails", async () => {
  const { dir, stateDir, launch } = localLaunch(
    "local-pickup-ledger-refused",
    (real, head) => localForge(real, head, "refuse-ledger"),
  );
  const release = join(dir, "release-ledger");
  const caller = launch();
  try {
    expect(await awaitFixtureMarker(join(dir, "ledger-write-started"))).toBe(
      true,
    );
  } finally {
    writeFileSync(release, "");
    await caller.exited;
    for (const ref of leaseRefsFor(stateDir, "999")) {
      const lease = readLease(ref);
      if (lease !== null) signalIfAlive(lease.pid, "SIGTERM");
    }
  }
  await expectSpawnExited(caller, 1);
  const report = (await new Response(caller.stdout).json()) as LocalLaunch;
  expect(report.status).toBe("failed");
  expect(report.tail.join("\n")).toContain("fixture ledger ownership refused");
  expect(leaseRefsFor(stateDir, "999")).toEqual([]);
}, 60_000);

it("does not confirm a second launch while the first is still seeking ledger admission", async () => {
  const { dir, launch } = localLaunch(
    "local-pickup-racing-admission",
    (real, head) => localForge(real, head, "refuse-ledger"),
  );
  const caller = launch();
  let duplicate: ReturnType<typeof launch> | undefined;
  try {
    expect(await awaitFixtureMarker(join(dir, "ledger-write-started"))).toBe(
      true,
    );
    duplicate = launch("1");
    // Wait until the second launcher has either found the held lease or
    // returned early. A bounded confirmation returns unconfirmed here.
    await expectSpawnExited(duplicate, 1);
    expect(await new Response(duplicate.stdout).json()).toMatchObject({
      status: "unconfirmed",
    });
  } finally {
    writeFileSync(join(dir, "release-ledger"), "");
    await caller.exited;
    if (duplicate !== undefined) await duplicate.exited;
  }
}, 60_000);

it.skipIf(
  skipsOnWindows("process-lifecycle", "a POSIX signal pauses the local loop"),
)(
  "does not report a stop when the local lease expires while its process is paused",
  async () => {
    const { dir, stateDir, launch, start } = localLaunch(
      "local-pickup-stale-stop",
      localForge,
      { stopGrace: "5" },
    );
    const caller = launch();
    await expectSpawnExited(caller, 0);
    const { lease, ref } = localLease(stateDir);
    let stop: ReturnType<typeof start> | undefined;
    try {
      process.kill(lease.pid, "SIGSTOP");
      stop = start("drives.ts", "--stop", "999");
      expect(
        await pollUntil(
          () => immediateStop(join(dir, "mailbox"), "999", 1) !== null,
          160,
        ),
      ).toBe(true);
      writeLease(ref, {
        ...lease,
        lastSeen: "2020-01-01T00:00:00.000Z",
        expiresAt: "2020-01-01T00:00:00.000Z",
      });
      await expectSpawnExited(stop, 1);
      expect(await new Response(stop.stdout).text()).toContain(
        "the stop is recorded",
      );
      expect(readLease(ref)?.pid).toBe(lease.pid);
    } finally {
      signalIfAlive(lease.pid, "SIGCONT");
      if (stop !== undefined) await stop.exited;
      if (!(await pollUntil(() => readLease(ref) === null, 120)))
        signalIfAlive(lease.pid, "SIGTERM");
    }
  },
  60_000,
);

it.skipIf(
  skipsOnWindows("process-lifecycle", "a POSIX signal stops the local loop"),
)(
  "SIGTERM settles a detached local loop that is running a round",
  async () => {
    const { dir, stateDir, launch } = localLaunch(
      "local-pickup-signal",
      (real, head) => localForge(real, head, "round"),
      {
        agent: (dir) => `#!/bin/sh
[ "$1" != --version ] || exit 0
printf '%s\n' "$$" > ${shellQuote(join(dir, "pass-pid"))}
${blockedPassScript(join(dir, "pass-started"), join(dir, "release-pass"))}
`,
      },
    );
    const caller = launch();
    await expectSpawnExited(caller, 0);
    const { lease, ref } = localLease(stateDir);
    const tree = treeLeaseRef(stateDir, lease.actor);
    try {
      expect(await awaitFixtureMarker(join(dir, "pass-started"))).toBe(true);
      const pid = await awaitFixturePid(join(dir, "pass-pid"));
      assert(pid !== null);
      const agent = await captureIdentity(pid);
      assert(agent.ok);
      process.kill(lease.pid, "SIGTERM");
      expect(
        await pollUntil(
          () => readLease(ref) === null && readTreeLease(tree) === null,
          320,
        ),
      ).toBe(true);
      expect(await isAlive(agent.value)).toMatchObject({
        ok: true,
        value: { state: "dead" },
      });
      expect(lastLedger(dir)).toMatchObject({
        driver: { state: "stopped", exit: 143 },
      });
    } finally {
      writeFileSync(join(dir, "release-pass"), "");
      signalIfAlive(lease.pid, "SIGTERM");
    }
  },
  120_000,
);
