import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { hostEnv } from "../../../lib/test-helpers/host-env.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { processTable } from "../../../plugin/shared/process-table.ts";
import {
  captureProcessTree,
  identityTargetsGone,
  signalIdentityTargets,
} from "../../../plugin/shared/process-tree.ts";
import { byPlatform } from "../../../lib/test-helpers/windows-skip.ts";
import {
  awaitObserved,
  capturedCommand,
  capturedRunner,
  installSnapshotFailureFixture,
} from "./foreground-wait-observation.ts";

const SCRIPT = resolve(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/foreground-wait.ts",
);
// Readiness, cancellation grace, and the command deadline are sequential.
// Keep a margin for process startup, observations, and finally cleanup.
const T = 240_000;
const GRACE_MS = 1000;
const PACING = {
  DRIVE_PR_FOREGROUND_WAIT_POLL_MS: "100",
  DRIVE_PR_FOREGROUND_WAIT_TRACK_MS: "200",
  DRIVE_PR_FOREGROUND_WAIT_KILL_GRACE_MS: String(GRACE_MS),
  // The gate waits behind several readiness observations, each of which may
  // take its full allowance under load. Leave enough budget for the complete
  // setup while still staying below this test's overall timeout.
  DRIVE_PR_FOREGROUND_WAIT_DEADLINE_GATE_TIMEOUT_MS: "150000",
};
const busy = "setInterval(() => {}, 1000)";
const bunCommand = (source: string) => [process.execPath, "-e", source];
const childTree = (source: string) =>
  `Bun.spawn([process.execPath, '-e', ${JSON.stringify(source)}], {stdout:'ignore',stderr:'ignore'}); ${busy}`;

test("an observed fixture boundary is not sampled again", async () => {
  let samples = 0;
  await awaitObserved("one successful observation", () => ++samples === 1);
  expect(samples).toBe(1);
});

describe("foreground-wait snapshot recovery", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), "fgwait-snapshot-"));
  });
  afterEach(() => rmSync(cwd, { recursive: true, force: true }));

  const latestGen = () => join(cwd, ".context", "foreground-wait", "gen-1");
  const pidOf = (name: string): number | null => {
    const file = join(latestGen(), name);
    return existsSync(file)
      ? Number.parseInt(readFileSync(file, "utf8"), 10)
      : null;
  };
  const alive = async (pid: number): Promise<boolean> =>
    (await processTable())?.some(
      (row) => row.pid === pid && !row.stat.startsWith("Z"),
    ) ?? true;
  const run = (env: Record<string, string>, ...args: string[]) =>
    Bun.spawnSync([process.execPath, SCRIPT, ...args], {
      cwd,
      stderr: "pipe",
      env: { ...hostEnv, ...PACING, ...env },
    });

  test(
    "a descendant recovered after a failed process snapshot receives its cancellation grace",
    async () => {
      const {
        broken,
        captured,
        deadlineGate,
        flag,
        nativeFailure,
        nativeFailed,
        path,
        restored,
      } = installSnapshotFailureFixture(cwd);
      const posix =
        byPlatform("only POSIX sends a cooperative TERM", {
          windows: "false",
          posix: "true",
        }) === "true";
      if (posix) {
        writeFileSync(join(cwd, "bunfig.toml"), 'preload = ["./signals.ts"]\n');
        writeFileSync(
          join(cwd, "signals.ts"),
          `
          import { existsSync, readFileSync, writeFileSync } from "node:fs";
          const kill = process.kill.bind(process);
          let termed;
          process.kill = (pid, signal) => {
            if (existsSync("descendant.pid") && pid === Number(readFileSync("descendant.pid", "utf8"))) {
              const now = Temporal.Now.instant().epochMilliseconds;
              if (signal === "SIGTERM") termed ??= now;
              if (signal === "SIGKILL" && termed !== undefined && !existsSync("grace-ms"))
                writeFileSync("grace-ms", String(now - termed), { flag: "wx" });
            }
            return kill(pid, signal);
          };
        `,
        );
      }
      let descendant: number | null = null;
      let runner: number | null = null;
      let runnerIdentity: { pid: number; start: string } | undefined;
      let cleanupTargets: { pid: number; start: string }[] = [];
      try {
        expectSpawnExit(
          run(
            {
              NODE_ENV: "test",
              DRIVE_PR_FOREGROUND_WAIT_CAPTURE_ACK: captured,
              DRIVE_PR_FOREGROUND_WAIT_CANCEL_MS: "60000",
              DRIVE_PR_FOREGROUND_WAIT_TIMEOUT: "3",
              DRIVE_PR_FOREGROUND_WAIT_DEADLINE_GATE: deadlineGate,
              PATH: path,
            },
            "launch",
            "--",
            ...bunCommand(
              childTree(
                `process.on("SIGTERM",()=>{require("node:fs").writeFileSync("termed.marker","term")});require("node:fs").writeFileSync("descendant.pid",String(process.pid));${busy}`,
              ),
            ),
          ),
          0,
        );
        await awaitObserved(
          "the runner recorded its command",
          () => pidOf("cmd.pid") !== null,
        );
        const command = pidOf("cmd.pid") as number;
        runner = pidOf("runner.pid") as number;
        cleanupTargets = await capturedRunner(runner, [command], (targets) => {
          cleanupTargets = targets;
          runnerIdentity ??= targets.find((target) => target.pid === runner);
        });
        await awaitObserved("the descendant announced itself", () =>
          existsSync(join(cwd, "descendant.pid")),
        );
        descendant = Number.parseInt(
          readFileSync(join(cwd, "descendant.pid"), "utf8"),
          10,
        );
        cleanupTargets = await capturedRunner(runner, [command, descendant]);
        const descendantIdentity = cleanupTargets.find(
          (target) => target.pid === descendant,
        );
        if (!descendantIdentity) throw new Error("Missing descendant identity");
        await capturedCommand(captured, [command, descendant]);
        rmSync(restored, { force: true });
        writeFileSync(flag, "");
        writeFileSync(deadlineGate, "");
        await awaitObserved(
          "the process snapshot failed after the deadline began",
          () => existsSync(broken),
        );
        await awaitObserved(
          "the deadline ended the command while snapshots failed",
          () => alive(command).then((isAlive) => !isAlive),
        );
        writeFileSync(nativeFailure, "");
        rmSync(flag);
        await awaitObserved("the native process snapshot failed", () =>
          existsSync(nativeFailed),
        );
        expect(existsSync(restored)).toBe(false);
        rmSync(nativeFailure);
        await awaitObserved("the process snapshot recovered", () =>
          existsSync(restored),
        );
        const waited = run({}, "wait", "--max-sec", "40");
        expectSpawnExit(waited, 30);
        if (posix) {
          if (!existsSync(join(cwd, "grace-ms"))) {
            const liveRow = (await processTable())?.find(
              (row) => row.pid === descendant,
            );
            throw new Error(
              `No grace signal evidence: ${waited.stdout.toString()}\n${JSON.stringify(
                {
                  descendantIdentity,
                  liveRow,
                  capture: readFileSync(captured, "utf8"),
                  termed: existsSync(join(cwd, "termed.marker")),
                },
              )}`,
            );
          }
          expect(
            Number(readFileSync(join(cwd, "grace-ms"), "utf8")),
          ).toBeGreaterThanOrEqual(GRACE_MS);
          expect(existsSync(join(cwd, "termed.marker"))).toBe(true);
        }
        await awaitObserved("the captured descendant has stopped", () =>
          identityTargetsGone([descendantIdentity]),
        );
        expect(
          JSON.parse(readFileSync(join(latestGen(), "result.json"), "utf8"))
            .treeWitnessed,
        ).toBe(
          byPlatform(
            "Windows cannot witness descendants after its unresolved-child fallback",
            { windows: "false", posix: "true" },
          ) === "true",
        );
      } finally {
        rmSync(flag, { force: true });
        rmSync(nativeFailure, { force: true });
        if (runner !== null) {
          const liveTargets = await captureProcessTree(runner);
          if (
            liveTargets?.some(
              (target) =>
                target.pid === runnerIdentity?.pid &&
                target.start === runnerIdentity.start,
            )
          ) {
            cleanupTargets = [...cleanupTargets, ...liveTargets].filter(
              (target, index, targets) =>
                targets.findIndex(
                  (candidate) =>
                    candidate.pid === target.pid &&
                    candidate.start === target.start,
                ) === index,
            );
          }
        }
        await signalIdentityTargets(cleanupTargets, "SIGKILL");
      }
    },
    T,
  );
});
