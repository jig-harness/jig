/**
 * The resource lock's occupancy, as another mechanism reads it: the runs
 * holding a slot, and the runs announcing they wait for one, each counted
 * only while its pid answers.
 */
import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { readResourceLockSamples } from "../resource-lock-samples.ts";
import { lockOccupancy, resourceLockRuns } from "../resource-lock.ts";
import { shareHostId } from "./resource-lock-host-id.ts";

const LOCK = resolve(import.meta.dir, "../resource-lock.ts");
const LIVENESS = resolve(import.meta.dir, "../liveness.ts");
const SHARE_HOST_ID = resolve(import.meta.dir, "./resource-lock-host-id.ts");
/** The lock run as a command: its `main` over `-- true`. */
const RUN = `const { main } = await import(${JSON.stringify(LOCK)}); process.exitCode = await main(["--", "true"]);`;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true });
});

function root(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jig-lock-occupancy-")));
  dirs.push(dir);
  return dir;
}

/** A pid no process holds: one a finished child had. */
function deadPid(): number {
  const child = Bun.spawnSync(["true"]);
  return child.pid;
}

describe("the lock's occupancy", () => {
  it("counts an unverifiable live waiter without attributing its workspace", () => {
    const dir = root();
    writeFileSync(
      join(dir, `jig-lock.heavy.waiting.${process.pid}`),
      JSON.stringify({ pid: process.pid, host: "", start: "", workspace: dir }),
    );
    expect(resourceLockRuns(dir, "heavy")).toEqual({
      holders: 0,
      waiters: 1,
      settled: 0,
      runs: [{ workspace: null }],
    });
  });

  it.if(process.platform !== "win32")(
    "unreadable holder and waiter metadata never blocks the occupancy read",
    () => {
      const dir = root();
      const lock = join(dir, "jig-lock.heavy");
      symlinkSync(String(process.pid), lock);
      expectSpawnExit(
        Bun.spawnSync([
          "mkfifo",
          `${lock}.holder`,
          `${lock}.waiting.${process.pid}`,
        ]),
        0,
      );
      const program = `const { resourceLockRuns } = await import(${JSON.stringify(LOCK)});
        console.log(JSON.stringify(resourceLockRuns(${JSON.stringify(dir)}, "heavy")));`;
      const child = Bun.spawnSync([process.execPath, "-e", program], {
        timeout: 5000,
      });
      expectSpawnExit(child, 0);
      expect(JSON.parse(child.stdout.toString())).toEqual({
        holders: 1,
        waiters: 1,
        settled: 0,
        runs: [{ workspace: null }],
      });
    },
  );

  it.if(process.platform !== "win32")(
    "counts the live holders across its slots and the live waiters' announcements",
    () => {
      const dir = root();
      symlinkSync(String(process.pid), join(dir, "jig-lock.heavy"));
      symlinkSync(String(process.pid), join(dir, "jig-lock.heavy-slot-2"));
      writeFileSync(join(dir, `jig-lock.heavy.waiting.${process.pid}`), "");
      writeFileSync(join(dir, `jig-lock.heavy.waiting.${deadPid()}`), "");
      writeFileSync(join(dir, `jig-lock.other.waiting.${process.pid}`), "");
      expect(lockOccupancy(dir, "heavy")).toEqual({ holders: 2, waiters: 1 });
      expect(resourceLockRuns(dir, "heavy")).toEqual({
        holders: 2,
        waiters: 1,
        settled: 0,
        runs: [{ workspace: null }],
      });
      writeFileSync(
        join(dir, "jig-lock.heavy.holder"),
        JSON.stringify({
          pid: process.pid,
          host: "",
          start: "",
          workspace: dir,
        }),
      );
      expect(resourceLockRuns(dir, "heavy").runs).toEqual([{ workspace: dir }]);
      expect(lockOccupancy(join(dir, "missing"), "heavy")).toEqual({
        holders: 0,
        waiters: 0,
      });
    },
  );

  it.if(process.platform !== "win32")(
    "counts a holder as settled once the load average shows it, once however many slots it holds",
    () => {
      const dir = root();
      const slots = ["jig-lock.heavy", "jig-lock.heavy-slot-2"];
      for (const slot of slots)
        symlinkSync(String(process.pid), join(dir, slot));
      expect(resourceLockRuns(dir, "heavy").settled).toBe(0);
      const old = new Date(Date.now() - 5 * 60_000);
      for (const slot of slots) lutimesSync(join(dir, slot), old, old);
      expect(resourceLockRuns(dir, "heavy")).toMatchObject({
        holders: 2,
        settled: 1,
      });
    },
  );

  it.if(process.platform !== "win32")(
    "a run announces its wait while the lock is held, and withdraws it once it holds a slot",
    async () => {
      const dir = root();
      const held = join(dir, "jig-lock.heavy");
      symlinkSync(String(process.pid), held);
      shareHostId(dir);
      // A CI runner sets CI, which makes the lock run its command unlocked.
      const { CI: _ci, RESOURCE_LOCK_BYPASS: _bypass, ...env } = process.env;
      const lockEnv = {
        ...env,
        HOME: dir,
        USERPROFILE: dir,
        LOCK_ROOT: dir,
        LOCK_NAME: "heavy",
        LOCK_SLOTS: "1",
        LOCK_TIMEOUT: "30",
        LOCK_POLL: "0.05",
      };
      const child = Bun.spawn([process.execPath, "-e", RUN], {
        cwd: dir,
        env: lockEnv,
        stdout: "pipe",
        stderr: "pipe",
      });
      try {
        const deadline = performance.now() + 20_000;
        // The live PID counts as a waiter before its workspace is readable.
        let runs = resourceLockRuns(dir, "heavy");
        while (
          runs.runs[0]?.workspace !== dir &&
          performance.now() < deadline
        ) {
          await Bun.sleep(25);
          runs = resourceLockRuns(dir, "heavy");
        }
        expect(runs).toEqual({
          holders: 1,
          waiters: 1,
          settled: 0,
          runs: [{ workspace: dir }, { workspace: null }],
        });
        expect(lockOccupancy(dir, "heavy")).toEqual({ holders: 1, waiters: 1 });
        rmSync(held);
        const [stdout, stderr, exitCode] = await Promise.all([
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
          child.exited,
        ]);
        expectSpawnExit({ stdout, stderr, exitCode }, 0);
      } finally {
        if (child.exitCode === null) child.kill();
        await child.exited;
      }
      expect(readdirSync(dir).filter((f) => f.includes(".waiting."))).toEqual(
        [],
      );
      expect(existsSync(held)).toBe(false);
      const [sample] = readResourceLockSamples("heavy", undefined, lockEnv);
      expect(sample?.waitMs).toBeGreaterThan(0);
    },
    30_000,
  );

  it.if(process.platform !== "win32")(
    "attributes a waiter's workspace when both processes fall back to the user host id",
    () => {
      const parentHome = root();
      const dir = root();
      const waiterScript = `
        Object.defineProperty(process, "platform", { value: "freebsd" });
        const { main } = await import(${JSON.stringify(LOCK)});
        process.exitCode = await main(["--", "true"]);
      `;
      const parentScript = `
        Object.defineProperty(process, "platform", { value: "freebsd" });
        const { rmSync, symlinkSync } = await import("node:fs");
        const { join } = await import("node:path");
        const { expectSpawnExit } = await import(${JSON.stringify(resolve(import.meta.dir, "../../../lib/test-helpers/expect-spawn-exit.ts"))});
        const { thisHost } = await import(${JSON.stringify(LIVENESS)});
        const { resourceLockRuns } = await import(${JSON.stringify(LOCK)});
        const { shareHostId } = await import(${JSON.stringify(SHARE_HOST_ID)});
        const dir = ${JSON.stringify(dir)};
        const held = join(dir, "jig-lock.heavy");
        symlinkSync(String(process.pid), held);
        shareHostId(dir);
        const { CI: _ci, RESOURCE_LOCK_BYPASS: _bypass, ...env } = process.env;
        const lockEnv = {
          ...env,
          HOME: dir,
          USERPROFILE: dir,
          LOCK_ROOT: dir,
          LOCK_NAME: "heavy",
          LOCK_SLOTS: "1",
          LOCK_TIMEOUT: "30",
          LOCK_POLL: "0.05",
        };
        const child = Bun.spawn([process.execPath, "-e", ${JSON.stringify(waiterScript)}], {
          cwd: dir,
          env: lockEnv,
          stdout: "pipe",
          stderr: "pipe",
        });
        try {
          const deadline = performance.now() + 20_000;
          let runs = resourceLockRuns(dir, "heavy");
          while (runs.runs[0]?.workspace !== dir && performance.now() < deadline) {
            await Bun.sleep(25);
            runs = resourceLockRuns(dir, "heavy");
          }
          if (runs.runs[0]?.workspace !== dir) {
            throw new Error("waiter workspace was not attributed: " + JSON.stringify(runs));
          }
          rmSync(held);
          const [stdout, stderr, exitCode] = await Promise.all([
            new Response(child.stdout).text(),
            new Response(child.stderr).text(),
            child.exited,
          ]);
          expectSpawnExit({ stdout, stderr, exitCode }, 0);
          console.log(JSON.stringify({ hostId: thisHost().hostId, runs }));
        } finally {
          if (child.exitCode === null) child.kill();
          await child.exited;
        }
      `;
      const result = Bun.spawnSync([process.execPath, "-e", parentScript], {
        env: { ...process.env, HOME: parentHome, USERPROFILE: parentHome },
        stdout: "pipe",
        stderr: "pipe",
        timeout: 30_000,
      });
      expectSpawnExit(result, 0);
      const output = JSON.parse(result.stdout.toString().trim());
      expect(output.hostId).toMatch(/^[0-9a-f]{32}$/);
      expect(output.runs).toEqual({
        holders: 1,
        waiters: 1,
        settled: 0,
        runs: [{ workspace: dir }, { workspace: null }],
      });
      const parentRaw = readFileSync(
        join(parentHome, ".local", "state", "jig", "host-id"),
        "utf8",
      ).trim();
      const childRaw = readFileSync(
        join(dir, ".local", "state", "jig", "host-id"),
        "utf8",
      ).trim();
      expect(childRaw).toBe(parentRaw);
    },
    30_000,
  );

  it.if(process.platform !== "win32")(
    "ignores an unusable or unrelated host id file without failing",
    () => {
      const cases = [
        "directory",
        "symlink-to-directory",
        "fifo",
        "unrelated",
        ...(process.getuid?.() === 0 ? [] : ["unreadable"]),
      ] as const;
      for (const kind of cases) {
        const parentHome = root();
        const dir = root();
        const state = join(parentHome, ".local", "state", "jig");
        const source = join(state, "host-id");
        mkdirSync(state, { recursive: true, mode: 0o700 });
        if (kind === "directory") {
          mkdirSync(source);
        } else if (kind === "symlink-to-directory") {
          const targetDir = join(parentHome, "target-dir");
          mkdirSync(targetDir);
          symlinkSync(targetDir, source);
        } else if (kind === "fifo") {
          expectSpawnExit(Bun.spawnSync(["mkfifo", source]), 0);
        } else if (kind === "unreadable") {
          writeFileSync(source, "11111111-1111-4111-8111-111111111111\n", {
            mode: 0o000,
          });
        } else {
          writeFileSync(source, "11111111-1111-4111-8111-111111111111\n");
        }
        try {
          const withMachineId = `
            import { mock } from "bun:test";
            import * as fs from "node:fs";
            const { readFileSync } = fs;
            Object.defineProperty(process, "platform", { value: "linux" });
            mock.module("node:fs", () => ({
              ...fs,
              readFileSync(path, options) {
                if (path === "/etc/machine-id")
                  return "0123456789abcdef0123456789abcdef\\n";
                return readFileSync(path, options);
              },
            }));
            const { shareHostId } = await import(${JSON.stringify(SHARE_HOST_ID)});
            shareHostId(${JSON.stringify(dir)});
          `;
          const machineRun = Bun.spawnSync(
            [process.execPath, "-e", withMachineId],
            {
              env: {
                ...process.env,
                HOME: parentHome,
                USERPROFILE: parentHome,
              },
              stdout: "pipe",
              stderr: "pipe",
              timeout: 5000,
            },
          );
          expectSpawnExit(machineRun, 0, `machine-id host with ${kind}`);
          expect(
            existsSync(join(dir, ".local", "state", "jig", "host-id")),
          ).toBe(false);

          // On a fallback host, `userHostId()` in `liveness.ts` opens the file
          // with blocking `readFileSync`, so a FIFO hangs inside `thisHost()`
          // before `shareHostId` checks it.
          if (kind !== "unrelated" && kind !== "fifo") {
            const withoutMachineId = `
              Object.defineProperty(process, "platform", { value: "freebsd" });
              const { shareHostId } = await import(${JSON.stringify(SHARE_HOST_ID)});
              shareHostId(${JSON.stringify(dir)});
            `;
            const fallbackRun = Bun.spawnSync(
              [process.execPath, "-e", withoutMachineId],
              {
                env: {
                  ...process.env,
                  HOME: parentHome,
                  USERPROFILE: parentHome,
                },
                stdout: "pipe",
                stderr: "pipe",
                timeout: 5000,
              },
            );
            expectSpawnExit(fallbackRun, 0, `fallback host with ${kind}`);
            expect(
              existsSync(join(dir, ".local", "state", "jig", "host-id")),
            ).toBe(false);
          }
        } finally {
          if (kind === "unreadable") chmodSync(source, 0o600);
        }
      }
    },
    30_000,
  );
});
