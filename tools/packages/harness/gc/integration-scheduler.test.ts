import { expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { dump } from "../../../../plugin/shared/yaml.ts";

import { run, runInstall, setup } from "./integration-fixture.ts";

/**
 * The scheduler variants the install round trip runs under: launchd on macOS;
 * on Linux both systemd and cron, chosen by whether the user manager's socket
 * exists under `XDG_RUNTIME_DIR`.
 */
const schedulerVariants =
  process.platform === "linux" ? ["systemd", "cron"] : [process.platform];

test
  .skipIf(
    skipsOnWindows(
      "powershell",
      "GC scheduler installation supports launchd, systemd and cron on macOS/Linux",
    ),
  )
  .each(schedulerVariants)(
  "confirmed install preserves unrelated settings and uninstall removes only its job (%s)",
  (variant) => {
    const f = setup();
    const bin = join(f.root, "bin");
    mkdirSync(bin);
    const log = join(f.root, "scheduler-calls.jsonl"),
      cron = join(f.root, "crontab"),
      loaded = join(f.root, "loaded"),
      enabled = join(f.root, "enabled"),
      timer = join(f.user, ".config/systemd/user/jig-gc.timer");
    const runtime = join(f.root, "runtime");
    mkdirSync(join(runtime, "systemd"), { recursive: true });
    if (variant === "systemd")
      writeFileSync(join(runtime, "systemd", "private"), "");
    f.env.XDG_RUNTIME_DIR = runtime;
    const source = (name: string) => `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const args=process.argv.slice(2); appendFileSync(${JSON.stringify(log)}, JSON.stringify({ program:${JSON.stringify(name)},args })+"\\n");
if (${JSON.stringify(name)} === "launchctl") {
  if(args[0]==="print") process.exit(existsSync(${JSON.stringify(loaded)})?0:113);
  if(args[0]==="bootstrap") writeFileSync(${JSON.stringify(loaded)},"loaded");
  if(args[0]==="bootout") rmSync(${JSON.stringify(loaded)},{force:true});
}
if (${JSON.stringify(name)} === "systemctl") {
  if(args[1]==="show") console.log("LoadState=" + (existsSync(${JSON.stringify(timer)})?"loaded":"not-found") + "\\nUnitFileState=" + (existsSync(${JSON.stringify(enabled)})?"enabled":"disabled") + "\\nActiveState=" + (existsSync(${JSON.stringify(loaded)})?"active":"inactive"));
  if(args[1]==="enable") { writeFileSync(${JSON.stringify(enabled)},""); if(args.includes("--now")) writeFileSync(${JSON.stringify(loaded)},""); }
  if(args[1]==="disable") { rmSync(${JSON.stringify(enabled)},{force:true}); rmSync(${JSON.stringify(loaded)},{force:true}); }
}
if (${JSON.stringify(name)} === "crontab") {
  if(args[0]==="-l") { if(!existsSync(${JSON.stringify(cron)})) { console.error("no crontab"); process.exit(1); } process.stdout.write(readFileSync(${JSON.stringify(cron)},"utf8")); }
  else writeFileSync(${JSON.stringify(cron)}, await Bun.stdin.text());
}
`;
    for (const name of ["launchctl", "systemctl", "crontab"])
      writeFakeProgram(join(bin, name), source(name));
    const homeText = readFileSync(f.homeFile, "utf8");
    writeFileSync(f.homeFile, `${homeText}personal_setting: preserved\n`);
    f.env.PATH = `${bin}${delimiter}${f.env.PATH}`;
    // A lock wait the heavy-run lock would refuse is refused before any write.
    f.env.LOCK_TIMEOUT = "soon";
    const before = readFileSync(f.homeFile, "utf8");
    const refused = runInstall(f, [
      "install",
      "--repo",
      f.repo,
      "--yes",
    ]).result;
    expectSpawnExit(refused, 1);
    expect(refused.stderr.toString()).toContain("LOCK_TIMEOUT must be");
    expect(readFileSync(f.homeFile, "utf8")).toBe(before);
    f.env.LOCK_TIMEOUT = "60";
    const { program, result: installed } = runInstall(f, [
      "install",
      "--repo",
      f.repo,
      "--yes",
    ]);
    expectSpawnExit(installed, 0);
    expect(readFileSync(f.homeFile, "utf8")).toContain(
      "personal_setting: preserved",
    );
    const jobs: Record<string, string> = {
      darwin: join(f.user, "Library/LaunchAgents/dev.jig.gc.plist"),
      systemd: join(f.user, ".config/systemd/user/jig-gc.service"),
      cron,
    };
    const job = jobs[variant] as string;
    const content = readFileSync(job, "utf8");
    // The job runs the installed harness itself: no plugin, launcher or runtime option.
    expect(content).toContain(program);
    expect(content).toContain("--scheduled");
    expect(content).not.toMatch(/launcher|plugin|BUN_|NODE_OPTIONS/);
    // The job waits for the lock, and bounds its run, as configured at install.
    expect(content).toMatch(/LOCK_TIMEOUT(<\/key><string>|=)60\b/);
    if (variant !== "cron") expect(existsSync(loaded)).toBe(true);
    const removed = run(f, [
      "install",
      "--repo",
      f.repo,
      "--uninstall",
      "--machine",
      "--yes",
    ]);
    expectSpawnExit(removed, 0);
    expect(readFileSync(f.homeFile, "utf8")).toContain(
      "personal_setting: preserved",
    );
    if (variant === "cron")
      expect(readFileSync(cron, "utf8")).not.toContain("# jig-gc");
    else {
      expect(existsSync(job)).toBe(false);
      expect(existsSync(loaded)).toBe(false);
    }
  },
);

test.skipIf(
  skipsOnWindows(
    "powershell",
    "GC scheduler installation supports launchd, systemd and cron on macOS/Linux",
  ),
)("a failed scheduler update restores the machine configuration", () => {
  const f = setup();
  const bin = join(f.root, "bin");
  mkdirSync(bin);
  for (const name of ["launchctl", "systemctl", "crontab"])
    writeFakeProgram(
      join(bin, name),
      // Prior state reads as absent; every change fails.
      `#!/usr/bin/env bun
const args = process.argv.slice(2);
if (args[0] === "print") process.exit(113);
if (args[1] === "show") { console.log("LoadState=not-found\\nUnitFileState=\\nActiveState=inactive"); process.exit(0); }
console.error("no crontab: scheduler unavailable");
process.exit(1);
`,
    );
  f.env.PATH = `${bin}${delimiter}${f.env.PATH}`;
  writeFileSync(f.homeFile, dump({ gc: { repositories: [] } }));
  const previous = readFileSync(f.homeFile, "utf8");
  const { result } = runInstall(f, ["install", "--repo", f.repo, "--yes"]);
  expectSpawnExit(result, 1);
  expect(result.stderr.toString()).toContain("machine configuration");
  expect(readFileSync(f.homeFile, "utf8")).toBe(previous);
});

test.skipIf(
  skipsOnWindows(
    "powershell",
    "GC scheduler installation supports launchd, systemd and cron on macOS/Linux",
  ),
)("install refuses to schedule when no harness is installed", () => {
  const f = setup();
  const previous = readFileSync(f.homeFile, "utf8");
  const result = run(f, ["install", "--repo", f.repo, "--yes"]);
  expectSpawnExit(result, 1);
  expect(result.stderr.toString()).toContain(
    "jig gc install schedules the installed harness",
  );
  expect(readFileSync(f.homeFile, "utf8")).toBe(previous);
});

/**
 * Scheduler fakes that refuse to start a job built by this install, so the
 * update fails after replacing the previous job's files. systemd keeps the
 * timer's enablement and activity as two independent markers.
 */
function restoringFake(
  name: string,
  paths: { cron: string; enabled: string; active: string; units: string },
): string {
  const { cron, enabled, active, units } = paths;
  return `#!/usr/bin/env bun
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const refuse = (text) => { if (text.includes("--scheduled")) { console.error("refused"); process.exit(1); } };
if (${JSON.stringify(name)} === "crontab") {
  if (args[0] === "-l") process.stdout.write(readFileSync(${JSON.stringify(cron)}, "utf8"));
  else { const text = await Bun.stdin.text(); refuse(text); writeFileSync(${JSON.stringify(cron)}, text); }
}
if (${JSON.stringify(name)} === "launchctl") {
  if (args[0] === "print") process.exit(existsSync(${JSON.stringify(active)}) ? 0 : 113);
  if (args[0] === "bootout") rmSync(${JSON.stringify(active)}, { force: true });
  if (args[0] === "bootstrap") { refuse(readFileSync(args[2], "utf8")); writeFileSync(${JSON.stringify(active)}, ""); }
}
if (${JSON.stringify(name)} === "systemctl") {
  if (args[1] === "show") console.log("LoadState=loaded\\nUnitFileState=" + (existsSync(${JSON.stringify(enabled)}) ? "enabled" : "disabled") + "\\nActiveState=" + (existsSync(${JSON.stringify(active)}) ? "active" : "inactive"));
  if (args[1] === "disable") { rmSync(${JSON.stringify(enabled)}, { force: true }); rmSync(${JSON.stringify(active)}, { force: true }); }
  if (args[1] === "enable") { refuse(readFileSync(${JSON.stringify(join(units, "jig-gc.service"))}, "utf8")); writeFileSync(${JSON.stringify(enabled)}, ""); if (args.includes("--now")) writeFileSync(${JSON.stringify(active)}, ""); }
  if (args[1] === "start") writeFileSync(${JSON.stringify(active)}, "");
}
`;
}

test.skipIf(
  skipsOnWindows(
    "powershell",
    "GC scheduler installation supports launchd, systemd and cron on macOS/Linux",
  ),
)("a failed scheduler update restores the job that was running before", () => {
  const f = setup();
  const bin = join(f.root, "bin");
  mkdirSync(bin);
  const cron = join(f.root, "crontab"),
    enabled = join(f.root, "enabled"),
    active = join(f.root, "active");
  const plist = join(f.user, "Library/LaunchAgents/dev.jig.gc.plist");
  const units = join(f.user, ".config/systemd/user");
  for (const name of ["launchctl", "systemctl", "crontab"])
    writeFakeProgram(
      join(bin, name),
      restoringFake(name, { cron, enabled, active, units }),
    );
  mkdirSync(dirname(plist), { recursive: true });
  mkdirSync(units, { recursive: true });
  const previous = {
    [plist]: "previous launchd job\n",
    [join(units, "jig-gc.service")]: "previous service\n",
    [join(units, "jig-gc.timer")]: "previous timer\n",
    [cron]: "0 4 * * * previous-job # jig-gc\n",
  };
  for (const [path, text] of Object.entries(previous))
    writeFileSync(path, text);
  writeFileSync(enabled, "");
  writeFileSync(active, "");
  f.env.PATH = `${bin}${delimiter}${f.env.PATH}`;
  const { result } = runInstall(f, ["install", "--repo", f.repo, "--yes"]);
  expectSpawnExit(result, 1);
  expect(result.stderr.toString()).toContain("previous scheduler job restored");
  for (const [path, text] of Object.entries(previous))
    expect(readFileSync(path, "utf8")).toBe(text);
  expect(existsSync(active)).toBe(true);
});

test.skipIf(
  skipsOnWindows(
    "powershell",
    "GC scheduler installation supports launchd, systemd and cron on macOS/Linux",
  ),
)(
  "removing one repository keeps the job, without reading the installation",
  () => {
    const f = setup();
    const bin = join(f.root, "bin");
    mkdirSync(bin);
    const calls = join(f.root, "scheduler-calls");
    for (const name of ["launchctl", "systemctl", "crontab"])
      writeFakeProgram(
        join(bin, name),
        // The job the remaining repository runs must not be read or rewritten.
        `#!/usr/bin/env bun
require("node:fs").appendFileSync(${JSON.stringify(calls)}, "${name}\\n");
process.exit(1);
`,
      );
    const other = { ...f.machine.repositories[0], path: join(f.root, "other") };
    writeFileSync(
      f.homeFile,
      dump({ gc: { repositories: [...f.machine.repositories, other] } }),
    );
    const result = run(f, [
      "install",
      "--repo",
      f.repo,
      "--uninstall",
      "--yes",
    ]);
    expectSpawnExit(result, 0);
    const text = readFileSync(f.homeFile, "utf8");
    expect(text).toContain(other.path);
    expect(text).not.toContain(`path: ${f.repo}\n`);
    expect(existsSync(calls)).toBe(false);
  },
);
