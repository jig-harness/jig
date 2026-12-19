/**
 * The dashboard's timer job, retired with its command: a host an earlier
 * release gave one still has it after the upgrade, so `jig dispatch install`
 * (and its removal) takes it away where it is present, and says nothing of it
 * where it is not.
 */
import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { currentMs } from "../../shared/time.ts";
import { withFileLock } from "../../shared/file-lock.ts";
import { ownIdentity } from "../../shared/liveness.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { retireDashboardReader, retiredDashboardJobSpec } from "../install.ts";

describe("the retired dashboard job", () => {
  it("keeps the names an earlier release installed it under", () => {
    const spec = retiredDashboardJobSpec();
    expect([spec.name, spec.label]).toEqual([
      "jig-dispatch-dashboard",
      "dev.jig.dispatch-dashboard",
    ]);
  });

  /** `jig dispatch install` on a cron host whose crontab is `initial`: its output and the crontab it leaves. */
  function run(initial: string, uninstall: boolean) {
    const home = mkdtempSync(join(tmpdir(), "retired-dashboard-"));
    try {
      const bin = join(home, "bin");
      mkdirSync(bin);
      const store = join(home, "crontab.txt");
      writeFileSync(store, initial);
      const fake = join(bin, "crontab");
      writeFileSync(
        fake,
        `#!/bin/sh\nif [ "$1" = "-l" ]; then cat "${store}"; else cat > "${store}"; fi\n`,
      );
      chmodSync(fake, 0o755);
      const script = join(home, "jig.ts");
      writeFileSync(script, "");
      const source = [
        'Object.defineProperty(process, "platform", { value: "linux" });',
        `const { installDispatch } = await import(${JSON.stringify(resolve(import.meta.dir, "../install.ts"))});`,
        `const { parseMachineConfigText } = await import(${JSON.stringify(resolve(import.meta.dir, "../lib/machine-config.ts"))});`,
        'const machine = parseMachineConfigText("repositories: []\\n", "dispatch.yaml");',
        "if (!machine.ok) throw new Error(machine.failure.reason);",
        `process.exit(await installDispatch({ intervalMs: null, confirm: true, uninstall: ${uninstall} }, ${JSON.stringify(script)}, machine.value));`,
      ].join("\n");
      const { ORCA_CLI_COMMAND, ORCA_CLI_BIN_DIR, ...outer } = process.env;
      const r = Bun.spawnSync([process.execPath, "-e", source], {
        env: {
          ...outer,
          HOME: home,
          USERPROFILE: home,
          JIG_HOME: join(home, ".jig"),
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          // No user manager here: the scheduler is cron.
          XDG_RUNTIME_DIR: home,
        },
        timeout: 30_000,
      });
      return {
        r,
        out: r.stdout.toString(),
        crontab: readFileSync(store, "utf8"),
      };
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  const retired =
    "* * * * * /usr/bin/true dispatch dashboard --scheduled # jig-dispatch-dashboard\n";
  const other = "*/5 * * * * /usr/bin/true something # unrelated-job\n";

  it("removes the job where the host still has it, and nothing else", () => {
    const { r, out, crontab } = run(retired + other, true);
    expectSpawnExit(r, 0);
    expect(out).toContain("jig-dispatch-dashboard");
    expect(crontab).not.toContain("jig-dispatch-dashboard");
    expect(crontab).toContain("unrelated-job");
  });

  it("changes nothing about it where the host has no such job", () => {
    const { r, out, crontab } = run(other, true);
    expectSpawnExit(r, 0);
    expect(out).not.toContain(
      "Scheduler removed: crontab: jig-dispatch-dashboard",
    );
    expect(crontab).toBe(other);
  });
});

describe("the retired dashboard reader", () => {
  /** A state root holding the files a reader of an earlier release left. */
  function root(files: string[]): string {
    const dir = mkdtempSync(join(tmpdir(), "retired-reader-"));
    for (const name of files) writeFileSync(join(dir, name), "x");
    return dir;
  }

  it("needs no wait where there is no marker and no access file", async () => {
    const dir = root([]);
    try {
      expect(await retireDashboardReader(dir, 50)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("waits for a tick that already read the marker before reporting the reader stopped", async () => {
    const dir = root([]);
    let release!: () => void;
    try {
      const tick = withFileLock(
        dir,
        () =>
          new Promise<void>((done) => {
            release = done;
          }),
        { root: dir, name: "reader", waitMs: 100 },
      );
      expect(await retireDashboardReader(dir, 150)).toBe(false);
      release();
      await tick;
    } finally {
      release?.();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes the marker the reader polls and waits for its access file to go", async () => {
    const dir = root(["enabled", "access.json"]);
    try {
      const stopping = retireDashboardReader(dir, 5_000);
      // The reader stops itself once its marker is gone, taking its access file with it.
      const deadline = currentMs() + 5_000;
      while (existsSync(join(dir, "enabled")) && currentMs() < deadline)
        await Bun.sleep(20);
      rmSync(join(dir, "access.json"), { force: true });
      expect(await stopping).toBe(true);
      expect(existsSync(join(dir, "enabled"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports a reader that did not stop", async () => {
    const dir = root(["enabled", "access.json"]);
    try {
      expect(await retireDashboardReader(dir, 150)).toBe(false);
      expect(existsSync(join(dir, "enabled"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("removes a stale access file whose recorded reader is dead", async () => {
    const dir = root(["enabled"]);
    try {
      writeFileSync(
        join(dir, "access.json"),
        JSON.stringify({
          url: "http://127.0.0.1/?token=secret",
          identity: { ...ownIdentity(), pid: 2147483646 },
        }),
      );
      expect(await retireDashboardReader(dir, 50)).toBe(true);
      expect(existsSync(join(dir, "access.json"))).toBe(false);
      expect(existsSync(join(dir, "enabled"))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("fails closed for an access file whose recorded reader is alive", async () => {
    const dir = root(["enabled"]);
    try {
      writeFileSync(
        join(dir, "access.json"),
        JSON.stringify({
          url: "http://127.0.0.1/?token=secret",
          identity: ownIdentity(),
        }),
      );
      expect(await retireDashboardReader(dir, 150)).toBe(false);
      expect(existsSync(join(dir, "access.json"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
