import { expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";

const scheduler = resolve(
  import.meta.dir,
  "../../../../packages/harness/src/gc/scheduler/scheduler.ts",
);
const gcJob = resolve(
  import.meta.dir,
  "../../../../packages/harness/src/gc/job-spec.ts",
);

interface Markers {
  enabled: string;
  active: string;
  failDisable: string;
}
function fakeSystemctl(paths: Markers & { log: string }): string {
  const { enabled, active, failDisable, log } = paths;
  return `#!/usr/bin/env bun
import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(log)}, args.join(" ") + "\\n");
// systemd 252 answers is-enabled for a missing unit with only a diagnostic.
if (args[1] === "is-enabled" && process.env.NO_UNIT) { console.error("Failed to get unit file state for jig-gc.timer: No such file or directory"); process.exit(1); }
if (args[1] === "show") {
  if (process.env.BUS_DOWN) { console.error("Failed to connect to bus"); process.exit(1); }
  // A unit systemd has never seen has no unit file state at all.
  if (process.env.NO_UNIT) { console.log("LoadState=not-found\\nUnitFileState=\\nActiveState=inactive"); process.exit(0); }
  console.log("LoadState=loaded\\nUnitFileState=" + (existsSync(${JSON.stringify(enabled)}) ? "enabled" : "disabled") + "\\nActiveState=" + (existsSync(${JSON.stringify(active)}) ? "active" : "inactive"));
}
if (args[1] === "disable") {
  if (existsSync(${JSON.stringify(failDisable)})) { console.error("Failed to stop jig-gc.timer"); process.exit(1); }
  rmSync(${JSON.stringify(enabled)}, { force: true });
  if (args.includes("--now")) rmSync(${JSON.stringify(active)}, { force: true });
}
if (args[1] === "enable") {
  writeFileSync(${JSON.stringify(enabled)}, "");
  if (args.includes("--now")) writeFileSync(${JSON.stringify(active)}, "");
}
if (args[1] === "start") writeFileSync(${JSON.stringify(active)}, "");
`;
}
function driverSource(paths: Markers & { units: string }): string {
  const { units, enabled, active, failDisable } = paths;
  return `import { writeFileSync } from "node:fs";
import { restoreScheduler, snapshotScheduler } from ${JSON.stringify(scheduler)};
import { gcJobSpec } from ${JSON.stringify(gcJob)};
const read = await snapshotScheduler("systemd", gcJobSpec());
if (!read.ok) {
  console.error(read.failure.reason);
  process.exit(1);
}
const snapshot = read.value;
writeFileSync(${JSON.stringify(join(units, "jig-gc.timer"))}, "replacement timer\\n");
writeFileSync(${JSON.stringify(enabled)}, "");
writeFileSync(${JSON.stringify(active)}, "");
if (process.env.FAIL_DISABLE) writeFileSync(${JSON.stringify(failDisable)}, "");
const restored = await restoreScheduler(snapshot);
if (restored.ok) console.log("restored");
else {
  console.error(restored.failure.reason);
  process.exit(1);
}
`;
}

/**
 * A systemd user manager whose timer's enablement and activity are two
 * independent markers, as `systemctl` keeps them. `failDisable` makes
 * `disable` fail the way a stop that cannot complete does.
 */
function systemdFixture(state: {
  enabled: boolean;
  active: boolean;
  installed?: boolean;
}) {
  const root = mkdtempSync(join(tmpdir(), "gc-scheduler-"));
  const home = join(root, "home");
  const units = join(home, ".config/systemd/user");
  mkdirSync(units, { recursive: true });
  const bin = join(root, "bin");
  mkdirSync(bin);
  const enabled = join(root, "enabled"),
    active = join(root, "active"),
    failDisable = join(root, "fail-disable"),
    log = join(root, "calls.log");
  writeFakeProgram(
    join(bin, "systemctl"),
    fakeSystemctl({ enabled, active, failDisable, log }),
  );
  if (state.installed !== false) {
    writeFileSync(join(units, "jig-gc.service"), "previous service\n");
    writeFileSync(join(units, "jig-gc.timer"), "previous timer\n");
  }
  if (state.enabled) writeFileSync(enabled, "");
  if (state.active) writeFileSync(active, "");
  // Snapshot, then stand in for an install that replaced and started the
  // job, then restore: the child prints whether restoration succeeded.
  const driver = join(root, "driver.ts");
  writeFileSync(driver, driverSource({ units, enabled, active, failDisable }));
  const restore = (env: Record<string, string> = {}) =>
    Bun.spawnSync([process.execPath, driver], {
      env: {
        ...process.env,
        HOME: home,
        // homedir() reads USERPROFILE on Windows.
        USERPROFILE: home,
        PATH: `${bin}${delimiter}${process.env.PATH}`,
        ...env,
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 30000,
    });
  return { units, enabled, active, log, restore };
}

test("restoring an enabled but stopped timer leaves it stopped", () => {
  const f = systemdFixture({ enabled: true, active: false });
  expectSpawnExit(f.restore(), 0);
  expect(existsSync(f.enabled)).toBe(true);
  expect(existsSync(f.active)).toBe(false);
  expect(readFileSync(join(f.units, "jig-gc.timer"), "utf8")).toBe(
    "previous timer\n",
  );
});

test("restoring a disabled but running timer leaves it running", () => {
  const f = systemdFixture({ enabled: false, active: true });
  expectSpawnExit(f.restore(), 0);
  expect(existsSync(f.enabled)).toBe(false);
  expect(existsSync(f.active)).toBe(true);
});

test("a replacement timer that cannot be stopped fails the restoration", () => {
  const f = systemdFixture({ enabled: false, active: false });
  const result = f.restore({ FAIL_DISABLE: "1" });
  expectSpawnExit(result, 1);
  expect(result.stderr.toString()).toContain("Failed to stop jig-gc.timer");
  expect(readFileSync(f.log, "utf8")).not.toContain("daemon-reload");
});

test("a scheduler state that cannot be read stops before anything changes", () => {
  const f = systemdFixture({ enabled: true, active: true });
  const result = f.restore({ BUS_DOWN: "1" });
  expectSpawnExit(result, 1);
  expect(result.stderr.toString()).toContain(
    "Cannot establish scheduler state",
  );
  expect(readFileSync(f.log, "utf8")).not.toContain("disable");
});

test("a first install reads the missing timer as absent and restores to nothing", () => {
  const f = systemdFixture({ enabled: false, active: false, installed: false });
  expectSpawnExit(f.restore({ NO_UNIT: "1" }), 0);
  expect(existsSync(join(f.units, "jig-gc.timer"))).toBe(false);
  expect(readFileSync(f.log, "utf8")).not.toMatch(/^--user (enable|start) /m);
});

test("a launchd job that is not UTF-8 makes the snapshot unreadable, so a refresh never rewrites it", () => {
  const home = mkdtempSync(join(tmpdir(), "gc-launchd-"));
  const agents = join(home, "Library/LaunchAgents");
  mkdirSync(agents, { recursive: true });
  const driver = join(home, "driver.ts");
  writeFileSync(
    driver,
    `import { snapshotScheduler } from ${JSON.stringify(scheduler)};
import { gcJobSpec } from ${JSON.stringify(gcJob)};
const spec = gcJobSpec();
const read = await snapshotScheduler("launchd", spec);
console.log(JSON.stringify({ ok: read.ok, reason: read.ok ? "" : read.failure.reason, label: spec.label, text: read.ok ? Object.values(read.value.files)[0] : null }));
`,
  );
  const run = () =>
    Bun.spawnSync([process.execPath, driver], {
      env: { ...process.env, HOME: home },
    });
  // Learn the label from a run with no job: the read is a clean absence.
  const absent = run();
  const label = JSON.parse(
    absent.stdout.toString().trim().split("\n").at(-1) ?? "",
  ).label as string;
  writeFileSync(
    join(agents, `${label}.plist`),
    Buffer.concat([
      Buffer.from('<?xml version="1.0"?><plist><dict><key>A</key><string>'),
      Buffer.from([0xe9]),
      Buffer.from("</string></dict></plist>"),
    ]),
  );
  const refused = run();
  expectSpawnExit(refused, 0);
  const report = JSON.parse(
    refused.stdout.toString().trim().split("\n").at(-1) ?? "",
  );
  expect(report.ok).toBe(false);
  expect(report.reason).toContain("not valid UTF-8");
});

test("a launchd job with a UTF-8 byte order mark keeps it in the snapshot", () => {
  const home = mkdtempSync(join(tmpdir(), "gc-launchd-bom-"));
  const agents = join(home, "Library/LaunchAgents");
  mkdirSync(agents, { recursive: true });
  const driver = join(home, "driver.ts");
  writeFileSync(
    driver,
    `import { snapshotScheduler } from ${JSON.stringify(scheduler)};
import { gcJobSpec } from ${JSON.stringify(gcJob)};
const spec = gcJobSpec();
const read = await snapshotScheduler("launchd", spec);
console.log(JSON.stringify({ label: spec.label, text: read.ok ? Object.values(read.value.files)[0] : read.failure.reason }));
`,
  );
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "launchctl"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const run = () =>
    Bun.spawnSync([process.execPath, driver], {
      env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
    });
  const label = JSON.parse(
    run().stdout.toString().trim().split("\n").at(-1) ?? "",
  ).label as string;
  const xml = '<?xml version="1.0"?><plist><dict></dict></plist>';
  writeFileSync(
    join(agents, `${label}.plist`),
    Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(xml)]),
  );
  const done = run();
  expectSpawnExit(done, 0);
  const report = JSON.parse(
    done.stdout.toString().trim().split("\n").at(-1) ?? "",
  );
  expect(report.text).toBe(`\uFEFF${xml}`);
});

test("a removal snapshots a launchd job that is not UTF-8 and restores its exact bytes", () => {
  const home = mkdtempSync(join(tmpdir(), "gc-launchd-remove-"));
  const agents = join(home, "Library/LaunchAgents");
  mkdirSync(agents, { recursive: true });
  const installed = join(home, "installed.plist");
  const driver = join(home, "driver.ts");
  writeFileSync(
    driver,
    `import { readFileSync, rmSync } from "node:fs";
import { restoreScheduler, snapshotScheduler } from ${JSON.stringify(scheduler)};
import { jobPresent, readInstalledJob } from ${JSON.stringify(resolve(import.meta.dir, "../../../../packages/harness/src/gc/scheduler/installed-job.ts"))};
import { gcJobSpec } from ${JSON.stringify(gcJob)};
const spec = gcJobSpec();
const path = ${JSON.stringify(agents)} + "/" + spec.label + ".plist";
if (process.argv[2] === "label") { console.log(JSON.stringify({ label: spec.label })); process.exit(0); }
const strict = await snapshotScheduler("launchd", spec);
const read = await snapshotScheduler("launchd", spec, { removal: true });
if (!read.ok) { console.error(read.failure.reason); process.exit(1); }
const present = jobPresent(read.value);
const job = readInstalledJob(read.value);
// Stand in for the removal, then a failure after it that rolls it back.
rmSync(path);
const restored = await restoreScheduler(read.value);
console.log(JSON.stringify({ strict: strict.ok, present, job, restored: restored.ok, same: Buffer.compare(readFileSync(path), readFileSync(${JSON.stringify(installed)})) === 0 }));
`,
  );
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "launchctl"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const run = (...args: string[]) =>
    Bun.spawnSync([process.execPath, driver, ...args], {
      env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
    });
  const label = JSON.parse(
    run("label").stdout.toString().trim().split("\n").at(-1) ?? "",
  ).label as string;
  const bytes = Buffer.concat([
    Buffer.from('<?xml version="1.0"?><plist><dict><key>A</key><string>'),
    Buffer.from([0xe9]),
    Buffer.from("</string></dict></plist>"),
  ]);
  writeFileSync(installed, bytes);
  writeFileSync(join(agents, `${label}.plist`), bytes);
  const done = run();
  expectSpawnExit(done, 0);
  const report = JSON.parse(
    done.stdout.toString().trim().split("\n").at(-1) ?? "",
  );
  expect(report).toEqual({
    strict: false,
    present: true,
    job: null,
    restored: true,
    same: true,
  });
});

test("a rollback leaves a loaded launchd job running when its file was never changed", () => {
  const home = mkdtempSync(join(tmpdir(), "gc-launchd-untouched-"));
  const agents = join(home, "Library/LaunchAgents");
  mkdirSync(agents, { recursive: true });
  const log = join(home, "launchctl.log");
  const driver = join(home, "driver.ts");
  writeFileSync(
    driver,
    `import { restoreScheduler, snapshotScheduler } from ${JSON.stringify(scheduler)};
import { gcJobSpec } from ${JSON.stringify(gcJob)};
const spec = gcJobSpec();
if (process.argv[2] === "label") { console.log(JSON.stringify({ label: spec.label })); process.exit(0); }
const read = await snapshotScheduler("launchd", spec, { removal: true });
if (!read.ok) { console.error(read.failure.reason); process.exit(1); }
const restored = await restoreScheduler(read.value);
console.log(JSON.stringify({ restored: restored.ok }));
`,
  );
  const bin = join(home, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "launchctl"),
    `#!/bin/sh\necho "$@" >> ${log}\nexit 0\n`,
    { mode: 0o755 },
  );
  const run = (...args: string[]) =>
    Bun.spawnSync([process.execPath, driver, ...args], {
      env: { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}` },
    });
  const label = JSON.parse(
    run("label").stdout.toString().trim().split("\n").at(-1) ?? "",
  ).label as string;
  writeFileSync(
    join(agents, `${label}.plist`),
    Buffer.concat([
      Buffer.from("<plist>"),
      Buffer.from([0xe9]),
      Buffer.from("</plist>"),
    ]),
  );
  const done = run();
  expectSpawnExit(done, 0);
  const calls = readFileSync(log, "utf8");
  expect(calls).toContain("print");
  expect(calls).not.toContain("bootout");
  expect(calls).not.toContain("bootstrap");
});
