import { expect, test } from "bun:test";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { hasUserManager } from "./dispatcher-host-fixture.ts";
import { registerPackageTestUnit } from "./package-test-units.ts";

const resourceProbe = new URL(
  "./dispatcher-agent-limits-probe.ts",
  import.meta.url,
);
const cpuProbe = new URL("./dispatcher-cpu-probe.ts", import.meta.url);
const cpuCases = ["weights", "cap", "bandwidth", "missing"];

test
  .skipIf(!hasUserManager)
  .each(["memory", "tasks", "unset", "blocked", "refused", ...cpuCases])(
  "runs an agent in a real unit and removes only its group (limit: %s)",
  (resource) => {
    const cpu = cpuCases.includes(resource);
    const unit = `jig-host-test-${crypto.randomUUID()}`;
    registerPackageTestUnit(`${unit}.service`);
    const child = Bun.spawnSync(
      [
        "systemd-run",
        "--user",
        "--wait",
        "--pipe",
        "--collect",
        `--unit=${unit}`,
        "-p",
        "Delegate=yes",
        "-p",
        "MemoryMax=1G",
        "-p",
        "TasksMax=256",
        "-p",
        "RuntimeMaxSec=15",
        "--setenv=JIG_DISPATCHER_UNIT=1",
        process.execPath,
        (cpu ? cpuProbe : resourceProbe).pathname,
        resource,
      ],
      { timeout: 20_000 },
    );
    expectSpawnExit(child, 0, "agent limit probe");
    if (!cpu)
      expect(child.stdout.toString().trim()).toBe(`${resource}: cleared`);
  },
  25_000,
);
