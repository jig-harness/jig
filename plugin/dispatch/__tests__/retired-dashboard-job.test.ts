/**
 * The dashboard's timer job, retired with its command: a host an earlier
 * release gave one still has it after the upgrade, so `jig dispatch install`
 * (and its removal) takes it away where it is present, and says nothing of it
 * where it is not.
 */
import { describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { retiredDashboardJobSpec } from "../install.ts";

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
