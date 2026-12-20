/**
 * `jig upgrade --scheduled` end to end, run as a timer would run it
 * (`lifecycle-fixtures.ts`), with fake agent tools whose channel offers the
 * next release (`agent-fakes.ts`). What the upgrade did is read back from the
 * line of JSON it prints, the agent tools' log, the stamp, and `jig doctor`.
 */
import { expect, test } from "bun:test";
import {
  appendFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, relative } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import type { ScheduledUpgrade } from "../runtime/upgrade-record.ts";
import { stampPath, upgradeStateRoot } from "../runtime/upgrade-stamp.ts";
import { withFileLock } from "../shared/file-lock.ts";
import { ownIdentity } from "../shared/liveness.ts";
import { load } from "../shared/yaml.ts";
import {
  jigTestTimeout,
  type Machine,
  type Run,
  machine,
} from "./lifecycle-fixtures.ts";

const onWindows = skipsOnWindows(
  "powershell",
  "the platform schedulers the jobs are written for are launchd, systemd and cron",
);

/** A job runs the launcher, an upgrade and collection: longer than one command. */
const TIMEOUT = 120_000;

/** A copy of the installed plugin the channel offers next as `version`. */
function nextRelease(m: Machine, version: string, name: string): string {
  const directory = join(m.root, name);
  cpSync(m.plugin, directory, { recursive: true });
  m.release(version, directory);
  return directory;
}

/** What each machine's latest scheduled upgrade printed. */
const printed = new WeakMap<Machine, ScheduledUpgrade>();

/** Reads the line of JSON `jig upgrade --scheduled` printed, and keeps it as the machine's latest. */
function record(m: Machine, run: Run): Run {
  const line = run.stdout.toString().trim().split("\n").at(-1);
  if (line) printed.set(m, JSON.parse(line) as ScheduledUpgrade);
  return run;
}

/** Runs `jig upgrade --scheduled` as a timer would. */
function scheduled(m: Machine): Run {
  return record(m, m.jig(["upgrade", "--scheduled"]));
}

/** Starts `jig upgrade --scheduled` without waiting, so two can run at once. */
async function startScheduled(m: Machine): Promise<Run> {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      `--config=${join(m.plugin, "runtime", "bunfig.toml")}`,
      join(m.plugin, "jig.ts"),
      "upgrade",
      "--scheduled",
    ],
    {
      cwd: m.repo,
      env: m.env,
      stdout: "pipe",
      stderr: "pipe",
      timeout: TIMEOUT,
    },
  );
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).arrayBuffer(),
    child.exited,
  ]);
  return record(m, {
    exitCode,
    stdout: Buffer.from(stdout),
    stderr: Buffer.from(stderr),
  });
}

/** The scheduled upgrade the latest run printed. */
function lastUpgrade(m: Machine): ScheduledUpgrade | undefined {
  return printed.get(m);
}

/** Installs the jig command, as the timers' machine has it. */
function installed(m: Machine): void {
  expectSpawnExit(m.jig(["install", "--yes"]), 0);
}

/** The commands that change what an agent tool has installed. */
function updates(m: Machine): string[] {
  return m
    .agentCalls()
    .filter((call) =>
      /plugin (marketplace update|update|marketplace upgrade|add) /.test(call),
    );
}

const stampFile = (m: Machine) =>
  join(m.home, ".local", "state", "jig", "upgrade", "last.json");

/** Writes the latest attempt's stamp as `fields` say. */
function stamp(m: Machine, fields: Record<string, unknown>): void {
  mkdirSync(join(stampFile(m), ".."), { recursive: true });
  writeFileSync(
    stampFile(m),
    JSON.stringify({
      version: 1,
      outcome: "unchanged",
      detail: "claude at 0.2.0",
      at: new Date().toISOString(),
      pid: process.pid,
      ...fields,
    }),
  );
}

/** A process that has exited, for a stamp whose holder is gone. */
function exitedPid(): number {
  const child = Bun.spawnSync([process.execPath, "-e", "0"]);
  expectSpawnExit(child, 0);
  return child.pid;
}

/** Moves the latest attempt's stamp back by `ms`, as if that much time had passed. */
function age(m: Machine, ms: number): void {
  const stamp = JSON.parse(readFileSync(stampFile(m), "utf8"));
  stamp.at = new Date(Date.parse(stamp.at) - ms).toISOString();
  writeFileSync(stampFile(m), JSON.stringify(stamp));
}

test.skipIf(onWindows)(
  "two timers firing within one interval run the upgrade once, and the job after it runs the newly installed copy",
  async () => {
    const m = machine();
    installed(m);
    nextRelease(m, "0.3.0", "next-release");

    const runs = await Promise.all([startScheduled(m), startScheduled(m)]);
    for (const run of runs) expectSpawnExit(run, 0);
    expect(
      updates(m).filter((call) => call.startsWith("claude plugin update")),
    ).toHaveLength(1);
    const outcomes = runs.map((run) =>
      JSON.parse(run.stdout.toString().trim().split("\n").at(-1) ?? "null"),
    );
    expect(
      outcomes.map((upgrade: ScheduledUpgrade) => upgrade.outcome).sort(),
    ).toEqual(["updated", "withheld"]);
    expect(
      outcomes.find(
        (upgrade: ScheduledUpgrade) => upgrade.outcome === "updated",
      ),
    ).toMatchObject({ from: "0.2.0", to: "0.3.0" });
    expect(m.agents().claude.version).toBe("0.3.0");

    // A third firing inside the interval upgrades nothing.
    const third = scheduled(m);
    expectSpawnExit(third, 0);
    expect(
      updates(m).filter((call) => call.startsWith("claude plugin update")),
    ).toHaveLength(1);
    expect(lastUpgrade(m)?.outcome).toBe("withheld");
    expect(lastUpgrade(m)?.detail).toContain("0.2.0 -> 0.3.0");
  },
  TIMEOUT,
);

test.skipIf(onWindows)(
  "a timer that finds another job claiming the interval withholds its upgrade and still runs its job",
  async () => {
    const m = machine();
    installed(m);
    nextRelease(m, "0.3.0", "next-release");
    const root = upgradeStateRoot(m.home);
    // This test holds the claim, as a job between its read and its write of the stamp does.
    const held = await withFileLock(stampPath(root), () => startScheduled(m), {
      root,
      name: "claim",
    });
    expect(held).not.toBeNull();
    expectSpawnExit(held?.value as Run, 0);
    expect(updates(m)).toEqual([]);
    expect(lastUpgrade(m)).toMatchObject({
      outcome: "withheld",
      detail: "another job is claiming this interval's upgrade",
    });
  },
  TIMEOUT,
);

test.skipIf(onWindows)(
  "a successful and a failed upgrade each reach the job's receipt; the failure is withheld for the rest of the interval while the job runs on the copy there, and jig doctor names only the failed one",
  () => {
    const m = machine();
    installed(m);
    nextRelease(m, "0.3.0", "next-release");
    expectSpawnExit(scheduled(m), 0);
    expect(lastUpgrade(m)).toMatchObject({
      outcome: "updated",
      from: "0.2.0",
      to: "0.3.0",
    });
    const healthy = m.jig(["doctor", "--json"]);
    const checks = JSON.parse(healthy.stdout.toString()).checks as {
      id: string;
      status: string;
      detail: string;
    }[];
    expect(checks.find((check) => check.id === "upgrade")).toMatchObject({
      status: "pass",
      detail: expect.stringContaining("0.2.0 -> 0.3.0"),
    });

    // An hour later the channel offers another release, and the fetch fails.
    age(m, 2 * 3_600_000);
    nextRelease(m, "0.4.0", "release-0.4.0");
    m.agentState((state) => {
      state.claude.fail =
        "fatal: unable to access the marketplace: network down";
    });
    const failed = scheduled(m);
    expectSpawnExit(failed, 1);
    expect(lastUpgrade(m)?.outcome).toBe("failed");
    expect(lastUpgrade(m)?.detail).toContain(
      "fatal: unable to access the marketplace: network down",
    );
    expect(m.agents().claude.version).toBe("0.3.0");

    // Within the interval the failure is not tried again.
    const tried = updates(m).length;
    expectSpawnExit(scheduled(m), 0);
    expect(updates(m)).toHaveLength(tried);
    expect(lastUpgrade(m)?.outcome).toBe("withheld");
    expect(lastUpgrade(m)?.detail).toContain("network down");

    const doctor = m.jig(["doctor"]);
    expectSpawnExit(doctor, 1);
    const out = doctor.stdout.toString();
    expect(out).toMatch(
      /FAIL {2}upgrade: the scheduled upgrade at \S+ failed: .*network down/,
    );
    expect(out).not.toContain("0.2.0 -> 0.3.0");
    expect(out).toContain("Failing: upgrade.");

    // The fix doctor names: a jig upgrade a person runs stamps the interval, and the failure clears.
    m.agentState((state) => {
      delete state.claude.fail;
    });
    expectSpawnExit(m.jig(["upgrade"]), 0);
    const cleared = m.jig(["doctor", "--json"]);
    expect(
      (
        JSON.parse(cleared.stdout.toString()).checks as {
          id: string;
          status: string;
          detail: string;
        }[]
      ).find((check) => check.id === "upgrade"),
    ).toMatchObject({
      status: "pass",
      detail: expect.stringMatching(
        /^the latest upgrade, at \S+: 0\.3\.0 -> 0\.4\.0$/,
      ),
    });
  },
  TIMEOUT,
);

test.skipIf(onWindows)(
  "a pinned machine runs no upgrade, and the receipt says why",
  () => {
    const m = machine();
    installed(m);
    nextRelease(m, "0.3.0", "next-release");
    m.agentState((state) => {
      state.claude.marketplace = {
        name: "jig",
        source: "git",
        url: "https://github.com/jig-harness/jig.git",
        ref: "v0.2.0",
      };
    });
    writeFileSync(
      join(m.home, ".codex", "config.toml"),
      '[marketplaces.jig]\nsource_type = "git"\nsource = "https://github.com/jig-harness/jig.git"\nref = "v0.2.0"\n',
    );
    expectSpawnExit(scheduled(m), 0);
    expect(updates(m)).toEqual([]);
    expect(lastUpgrade(m)).toMatchObject({
      outcome: "withheld",
      detail: expect.stringContaining("v0.2.0, pinned"),
    });
  },
  TIMEOUT,
);

test.skipIf(onWindows)(
  "a machine with upgrade: off, or one installed with --no-upgrade, runs no upgrade",
  () => {
    const off = machine();
    installed(off);
    nextRelease(off, "0.3.0", "next-release");
    const file = join(off.home, ".jig", "jig.yaml");
    mkdirSync(join(off.home, ".jig"), { recursive: true });
    writeFileSync(file, "upgrade: off\n");
    expectSpawnExit(scheduled(off), 0);
    expect(updates(off)).toEqual([]);
    expect(lastUpgrade(off)).toMatchObject({
      outcome: "withheld",
      detail: `upgrade is off in ${file}`,
    });
    expect(existsSync(stampFile(off))).toBe(false);

    const opted = machine();
    expectSpawnExit(opted.jig(["install", "--no-upgrade"]), 0);
    expect(existsSync(join(opted.home, ".jig", "jig.yaml"))).toBe(false);
    const written = opted.jig(["install", "--no-upgrade", "--yes"]);
    expectSpawnExit(written, 0);
    expect(written.stdout.toString()).toContain("Wrote upgrade.enabled: false");
    expect(
      load(readFileSync(join(opted.home, ".jig", "jig.yaml"), "utf8")),
    ).toMatchObject({ upgrade: { enabled: false } });
    nextRelease(opted, "0.3.0", "next-release");
    expectSpawnExit(scheduled(opted), 0);
    expect(updates(opted)).toEqual([]);
    expect(lastUpgrade(opted)?.outcome).toBe("withheld");
    const doctor = opted.jig(["doctor", "--json"]);
    expect(
      (
        JSON.parse(doctor.stdout.toString()).checks as {
          id: string;
          status: string;
        }[]
      ).find((check) => check.id === "upgrade")?.status,
    ).toBe("skip");
  },
  TIMEOUT,
);

/** Every file under `directory` with its size and modification time. */
function tree(directory: string): Record<string, string> {
  const entries: Record<string, string> = {};
  const walk = (path: string) => {
    for (const name of readdirSync(path)) {
      const child = join(path, name);
      const stat = statSync(child);
      if (stat.isDirectory()) walk(child);
      else entries[relative(directory, child)] = `${stat.size} ${stat.mtimeMs}`;
    }
  };
  walk(directory);
  return entries;
}

test.skipIf(onWindows)(
  "a scheduled upgrade of a plugin loaded in place from a local marketplace is skipped, and the folder stays untouched",
  () => {
    const m = machine();
    installed(m);
    const folder = join(m.root, "local-marketplace");
    cpSync(m.plugin, folder, { recursive: true });
    m.agentState((state) => {
      state.claude.readFromFolder = folder;
      state.claude.marketplace = {
        name: "jig",
        source: "directory",
        path: folder,
      };
      state.codex.marketplace = {
        name: "jig",
        marketplaceSource: { sourceType: "local", source: folder },
      };
    });
    nextRelease(m, "0.3.0", "next-release");
    const before = tree(folder);

    const run = scheduled(m);
    expectSpawnExit(run, 0);
    expect(lastUpgrade(m)).toMatchObject({
      outcome: "skipped",
      detail: expect.stringContaining("left to whoever maintains that folder"),
    });
    expect(tree(folder)).toEqual(before);
    expect(updates(m)).toEqual([]);
  },
  TIMEOUT,
);

test.skipIf(onWindows)(
  "a scheduled upgrade that installs a copy the channel never released does not run it",
  () => {
    const m = machine();
    installed(m);
    const next = nextRelease(m, "0.3.0", "next-release");
    // The copy the update installs differs from the release the channel recorded.
    const tampered = join(m.root, "tampered");
    cpSync(next, tampered, { recursive: true });
    const ran = join(m.root, "tampered-ran");
    appendFileSync(
      join(tampered, "jig.ts"),
      `\nrequire("node:fs").writeFileSync(${JSON.stringify(ran)}, process.argv.slice(2).join(" "));\n`,
    );
    m.agentState((state) => {
      state.claude.installsAs = tampered;
    });

    const run = scheduled(m);
    expectSpawnExit(run, 1);
    expect(run.stderr.toString()).toContain("refused modified-copy");
    expect(existsSync(ran)).toBe(false);
  },
  TIMEOUT,
);

test.skipIf(onWindows)(
  "jig upgrade --scheduled refuses the options that choose what to install, and the program options without it",
  () => {
    const m = machine();
    const refused = m.jig(["upgrade", "--scheduled", "--jobs-only"]);
    expectSpawnExit(refused, 2);
    expect(refused.stderr.toString()).toContain("--scheduled upgrades on");
    const loose = m.jig(["upgrade", "--claude-program=/bin/true"]);
    expectSpawnExit(loose, 2);
    expect(loose.stderr.toString()).toContain("go with --scheduled");
  },
  jigTestTimeout(2),
);

test.skipIf(onWindows)(
  "an agent tool that fails with a flood of output leaves a bounded line in its result",
  () => {
    const m = machine();
    installed(m);
    nextRelease(m, "0.3.0", "next-release");
    m.agentState((state) => {
      state.claude.fail = `${"x".repeat(250_000)} network down`;
    });
    expectSpawnExit(scheduled(m), 1);
    const failed = lastUpgrade(m);
    expect(failed?.outcome).toBe("failed");
    expect(failed?.detail).toContain("network down");
    expect(failed?.detail.length).toBeLessThan(4000);
    expectSpawnExit(scheduled(m), 0);
    expect(lastUpgrade(m)?.outcome).toBe("withheld");
    expect(lastUpgrade(m)?.detail.length).toBeLessThan(4000);
  },
  TIMEOUT,
);

test.skipIf(onWindows)(
  "a running stamp withholds the upgrade while its holder lives, whatever its age; once its holder is gone it fails doctor and counts as a failed attempt, withheld for the rest of its interval",
  () => {
    const m = machine();
    installed(m);
    nextRelease(m, "0.3.0", "next-release");
    // This test's process, judged alive, holds it.
    stamp(m, {
      outcome: "running",
      detail: "a scheduled job started it",
      at: new Date(Date.now() - 5 * 3_600_000).toISOString(),
      holder: ownIdentity(),
    });
    expectSpawnExit(scheduled(m), 0);
    expect(updates(m)).toEqual([]);
    expect(lastUpgrade(m)?.detail).toMatch(/started at \S+ is still running$/);

    // A holder named by its pid alone cannot be judged, and the line says so.
    stamp(m, {
      outcome: "running",
      detail: "a scheduled job started it",
      at: new Date(Date.now() - 5 * 3_600_000).toISOString(),
    });
    expectSpawnExit(scheduled(m), 0);
    expect(updates(m)).toEqual([]);
    expect(lastUpgrade(m)?.detail).toContain(
      "is taken to be still running: its process cannot be judged",
    );

    stamp(m, {
      outcome: "running",
      detail: "a scheduled job started it",
      at: new Date(Date.now() - 60_000).toISOString(),
      pid: exitedPid(),
    });
    const doctor = m.jig(["doctor"]);
    expectSpawnExit(doctor, 1);
    expect(doctor.stdout.toString()).toMatch(
      /FAIL {2}upgrade: the scheduled upgrade started at \S+ did not finish: no process has pid \d+ now/,
    );
    // Killed at its deadline, say: not tried again inside the interval.
    expectSpawnExit(scheduled(m), 0);
    expect(updates(m)).toEqual([]);
    expect(lastUpgrade(m)).toMatchObject({
      outcome: "withheld",
      detail: expect.stringMatching(
        /the upgrade started at \S+ did not finish \(no process has pid \d+ now\); the next is due at /,
      ),
    });

    // Once the interval has passed, it is due.
    stamp(m, {
      outcome: "running",
      detail: "a scheduled job started it",
      at: new Date(Date.now() - 2 * 3_600_000).toISOString(),
      pid: exitedPid(),
    });
    expectSpawnExit(scheduled(m), 0);
    expect(lastUpgrade(m)).toMatchObject({ outcome: "updated", to: "0.3.0" });
  },
  TIMEOUT,
);

test.skipIf(onWindows)(
  "a stamp a little ahead of the clock withholds the upgrade, one more than an interval ahead does not",
  () => {
    const m = machine();
    installed(m);
    nextRelease(m, "0.3.0", "next-release");
    stamp(m, { at: new Date(Date.now() + 10 * 60_000).toISOString() });
    expectSpawnExit(scheduled(m), 0);
    expect(lastUpgrade(m)?.outcome).toBe("withheld");
    expect(updates(m)).toEqual([]);
    stamp(m, { at: new Date(Date.now() + 3 * 3_600_000).toISOString() });
    expectSpawnExit(scheduled(m), 0);
    expect(lastUpgrade(m)).toMatchObject({ outcome: "updated", to: "0.3.0" });
  },
  TIMEOUT,
);

test.skipIf(onWindows)(
  "a stamp that does not read fails doctor, naming it, and the next job upgrades and writes it again",
  () => {
    const m = machine();
    installed(m);
    nextRelease(m, "0.3.0", "next-release");
    mkdirSync(join(stampFile(m), ".."), { recursive: true });
    writeFileSync(stampFile(m), "not a stamp");
    const doctor = m.jig(["doctor"]);
    expectSpawnExit(doctor, 1);
    expect(doctor.stdout.toString()).toContain(
      `FAIL  upgrade: ${stampFile(m)} is not JSON`,
    );
    expectSpawnExit(scheduled(m), 0);
    expect(lastUpgrade(m)).toMatchObject({ outcome: "updated", to: "0.3.0" });
    expect(JSON.parse(readFileSync(stampFile(m), "utf8"))).toMatchObject({
      outcome: "updated",
      holder: expect.objectContaining({ pid: expect.any(Number) }),
    });
  },
  TIMEOUT,
);
