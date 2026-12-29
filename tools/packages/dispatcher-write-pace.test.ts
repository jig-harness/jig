// How fast a host writes while it prepares workspaces: one rate for all its
// preparations together, held by stopping their control groups for a moment.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { parseHostConfig } from "../../packages/dispatcher/src/host/config.ts";
import { reloadedRunners } from "../../packages/dispatcher/src/host/runner-reload.ts";
import {
  hold,
  pacedGroups,
  writeBudget,
  writesOf,
} from "../../packages/dispatcher/src/host/write-pace.ts";
import { hasUserManager, unitProperties } from "./dispatcher-host-fixture.ts";
import { skipsIsolation } from "./harness/isolated-host.ts";
import { registerPackageTestUnit } from "./package-test-units.ts";

describe("a budget of writes", () => {
  test("stops a writer for as long as it is ahead of the rate", () => {
    const spend = writeBudget(1_000, 0);
    expect(spend(50, 0)).toBe(0);
    expect(spend(200, 0)).toBe(200);
    expect(spend(0, 200)).toBe(0);
    expect(spend(100, 200)).toBe(100);
  });

  test("saves up no more than a moment of the rate", () => {
    const spend = writeBudget(1_000, 0);
    expect(spend(150, 60_000)).toBe(100);
  });

  test("never stops for more than a second at a time", () => {
    const spend = writeBudget(1_000, 0);
    expect(spend(5_050, 0)).toBe(1_000);
    expect(spend(0, 1_000)).toBe(1_000);
    expect(spend(0, 5_000)).toBe(0);
  });
});

test("a group whose writes can no longer be read goes on", async () => {
  const group = mkdtempSync(join(tmpdir(), "jig-write-hold-"));
  try {
    const frozen = () => readFileSync(join(group, "cgroup.freeze"), "utf8");
    const failure = new Error("EIO");
    const { promise, resolve } = Promise.withResolvers<unknown>();
    let looks = 0;
    const letGo = hold(
      group,
      () => {
        looks += 1;
        if (looks > 1) throw failure;
        return 20;
      },
      resolve,
    );
    expect(frozen()).toBe("1");
    expect(await promise).toBe(failure);
    expect(frozen()).toBe("0");
    letGo();
    expect(frozen()).toBe("0");
    expect(looks).toBe(2);
  } finally {
    rmSync(group, { recursive: true, force: true });
  }
});

describe("what a group wrote", () => {
  const counted = (
    run: (group: string, procs: (text: string) => void) => void,
  ) => {
    const group = mkdtempSync(join(tmpdir(), "jig-write-count-"));
    try {
      run(group, (text) => writeFileSync(join(group, "cgroup.procs"), text));
    } finally {
      rmSync(group, { recursive: true, force: true });
    }
  };

  test("counts a child once, before and after its parent takes its count", () =>
    counted((group, procs) => {
      const count: Record<string, number> = { "1": 10, "2": 500 };
      const writes = writesOf(
        group,
        () => expect.unreachable(),
        (pid) => count[pid],
      );
      procs("1\n2\n");
      expect(writes()).toBe(510);
      procs("1\n");
      expect(writes()).toBe(0);
      count["1"] = 530;
      expect(writes()).toBe(20);
      procs("3\n");
      count["3"] = 40;
      expect(writes()).toBe(40);
    }));

  test("names a process that never shows its count, not one that ends", () =>
    counted((group, procs) => {
      const reasons: unknown[] = [];
      const refusal = new Error("EACCES");
      const writes = writesOf(
        group,
        (error) => reasons.push(error),
        (pid) => {
          if (pid === "1") return 5;
          throw refusal;
        },
      );
      for (let look = 0; look < 300; look += 1) {
        procs(`1\n${1_000 + Math.floor(look / 50)}\n`);
        writes();
      }
      expect(reasons).toEqual([]);
      procs("1\n2\n");
      for (let look = 0; look < 300; look += 1) writes();
      expect(reasons).toEqual([refusal]);
    }));
});

test("a host without control groups prepares unpaced and says so once", () => {
  const logged: { event: string; details: object }[] = [];
  const open = pacedGroups(
    () => join(import.meta.dir, "no-such-group"),
    20,
    (event, details) => logged.push({ event, details }),
  );
  expect(open()).toBeUndefined();
  expect(open()).toBeUndefined();
  expect(logged.map(({ event }) => event)).toEqual([
    "preparation-pace-unavailable",
  ]);
});

describe("the rate in the host's configuration", () => {
  const base = {
    instance: "hub",
    state: "/tmp/jig-write-pace-state",
    harness: {
      program: "/bin/true",
      manifestDigest: `sha256:${"0".repeat(64)}`,
      packageDigest: `sha256:${"0".repeat(64)}`,
    },
    repositories: {},
    execution: { model: "claude-sonnet-5-5", procedure: "do-item", minutes: 5 },
    git: "/usr/bin/git",
    gh: "/usr/bin/gh",
  };
  const settings = (value?: unknown) =>
    parseHostConfig({
      ...base,
      ...(value === undefined ? {} : { preparationMiBPerSecond: value }),
    });
  const rate = (value?: unknown) => settings(value).preparationMiBPerSecond;

  test("is none unless the file names one", () => {
    expect(settings()).not.toHaveProperty("preparationMiBPerSecond");
    expect(rate(60)).toBe(60);
    expect(rate(200)).toBe(200);
    expect(rate(10)).toBe(10);
    expect(rate(100_000)).toBe(100_000);
  });

  test.each([
    ["adds", undefined, 60],
    ["changes", 60, 200],
    ["removes", 60, undefined],
  ])("stays when a reload %s it, which is refused", (_, now, next) => {
    expect(reloadedRunners(settings(now), settings(now))).toHaveLength(1);
    expect(() => reloadedRunners(settings(now), settings(next))).toThrow(
      "can be reloaded",
    );
  });

  test.each([0, -1, 9, 10.5, 100_001, "60", null])("is not %p", (value) => {
    expect(() => rate(value)).toThrow(
      '"preparationMiBPerSecond" is a whole number from 10 to 100000',
    );
  });
});

const probe = new URL("./dispatcher-write-pace-probe.ts", import.meta.url);

describe.skipIf(!hasUserManager)("in a real unit", () => {
  const runProbe = (
    name: string,
    properties = ["Delegate=yes", "Environment=JIG_DISPATCHER_UNIT=1"],
    scratch: string[] = [],
  ) => {
    const unit = `jig-host-test-${crypto.randomUUID()}`;
    registerPackageTestUnit(`${unit}.service`);
    const child = Bun.spawnSync(
      [
        ...["systemd-run", "--user", "--wait", "--pipe", "--collect"],
        ...[`--unit=${unit}`, "-p", "MemoryMax=1G", "-p", "RuntimeMaxSec=15"],
        ...properties.flatMap((property) => ["-p", property]),
        ...[process.execPath, probe.pathname, name, ...scratch],
      ],
      { timeout: 20_000 },
    );
    expectSpawnExit(child, 0, "write pace probe");
    expect(child.stdout.toString().trim()).toBe(`${name}: held`);
  };

  test("two preparations at once share one rate", () => {
    runProbe("shared");
  }, 25_000);

  test("a checkout that only reads routing keeps to it", () => {
    runProbe("routing");
  }, 25_000);

  test("a stopped program can be ended at once", () => {
    runProbe("ended");
  }, 25_000);

  test("a dispatcher killed while it holds a program leaves nothing stopped", () => {
    // The next start reads what the killed one noted here.
    const scratch = mkdtempSync(join(homedir(), ".jig-write-pace-test-"));
    try {
      // One restart and no more, so that a failure ends the unit too.
      // The unit starts again after every end; this one ends with its second run.
      const once = [
        "Restart=on-failure",
        "RestartSec=100ms",
        "StartLimitBurst=2",
      ];
      const limits = [...once, "StartLimitIntervalSec=60"];
      runProbe("restarted", [...unitProperties(), ...limits], [scratch]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  }, 25_000);

  test.skipIf(skipsIsolation("write pace"))(
    "the checkout and the setup of an attempt keep to it",
    () => {
      runProbe("workspace");
    },
    25_000,
  );
});
