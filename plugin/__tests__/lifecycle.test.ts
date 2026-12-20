/**
 * The lifecycle verbs end to end, each run as the installed plugin copy runs,
 * in a child with a scratch home and fake agent tools
 * (`lifecycle-fixtures.ts`): what `jig install` and `jig uninstall` write and
 * report, and the `jig` command on `PATH`.
 */
import { expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { JIG_TIMEOUT, jigTestTimeout, machine } from "./lifecycle-fixtures.ts";

const onWindows = skipsOnWindows(
  "powershell",
  "the fixture machine writes POSIX launcher scripts",
);

test.skipIf(onWindows)(
  "install writes the jig command only with --yes, and uninstall --machine removes it",
  () => {
    const m = machine();
    const preview = m.jig(["install"]);
    expectSpawnExit(preview, 0);
    expect(existsSync(join(m.home, ".local", "bin", "jig"))).toBe(false);

    const result = m.jig(["install", "--yes"]);
    expectSpawnExit(result, 0);
    const command = join(m.home, ".local", "bin", "jig");
    expect(statSync(command).mode & 0o111).not.toBe(0);
    expect(readFileSync(command, "utf8")).not.toContain("JIG_LAUNCHER_ROLE");

    const nothing = m.jig(["uninstall", "--yes"]);
    expectSpawnExit(nothing, 0);
    expect(nothing.stdout.toString()).toContain("--machine");
    expect(existsSync(command)).toBe(true);

    const removed = m.jig(["uninstall", "--machine", "--yes"]);
    expectSpawnExit(removed, 0);
    expect(existsSync(command)).toBe(false);
    expect(existsSync(join(m.home, ".local", "state", "jig", "launcher"))).toBe(
      false,
    );
  },
  jigTestTimeout(4),
);

test.skipIf(onWindows)(
  "the jig command runs the plugin copy the agent tool names at each run, so a plugin update reaches it without a new install",
  () => {
    const m = machine();
    expectSpawnExit(m.jig(["install", "--yes"]), 0);
    const command = join(m.home, ".local", "bin", "jig");
    const run = (...args: string[]) =>
      Bun.spawnSync([command, ...args], {
        cwd: m.repo,
        env: m.env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: JIG_TIMEOUT,
      });
    const help = run("--help");
    expectSpawnExit(help, 0);
    expect(help.stdout.toString()).toContain("Usage: jig install");

    // The update: the agent tool now names another copy of the plugin.
    const next = join(m.root, "next-release");
    mkdirSync(join(next, "runtime"), { recursive: true });
    writeFileSync(join(next, "runtime", "bunfig.toml"), "");
    writeFileSync(
      join(next, "jig.ts"),
      'console.log("next release: " + process.argv.slice(2).join(" "));\n',
    );
    m.movePlugin(next);
    const updated = run("doctor", "--json");
    expectSpawnExit(updated, 0);
    expect(updated.stdout.toString()).toBe("next release: doctor --json\n");
  },
  jigTestTimeout(3),
);

test.skipIf(onWindows)(
  "install refuses to replace a jig command it did not write",
  () => {
    const m = machine();
    const command = join(m.home, ".local", "bin", "jig");
    mkdirSync(join(m.home, ".local", "bin"), { recursive: true });
    writeFileSync(command, "#!/bin/sh\necho mine\n");
    const result = m.jig(["install", "--yes"]);
    expectSpawnExit(result, 1);
    expect(result.stderr.toString()).toContain("jig install did not write it");
    expect(readFileSync(command, "utf8")).toBe("#!/bin/sh\necho mine\n");
  },
  jigTestTimeout(1),
);

test.skipIf(onWindows).each(["0.111.0", "0.156.0"])(
  "the jig command release %s installed, with that release's launcher copy, still runs this plugin, and its upgrade refreshes it",
  (release) => {
    const m = machine();
    expectSpawnExit(m.jig(["install", "--yes"]), 0);
    const launcher = join(
      m.home,
      ".local",
      "state",
      "jig",
      "launcher",
      "launcher.ts",
    );
    const current = readFileSync(launcher, "utf8");
    copyFileSync(
      join(import.meta.dir, "fixtures", `launcher-${release}.ts`),
      launcher,
    );
    const run = (...args: string[]) =>
      Bun.spawnSync([join(m.home, ".local", "bin", "jig"), ...args], {
        cwd: m.repo,
        env: m.env,
        stdout: "pipe",
        stderr: "pipe",
        timeout: JIG_TIMEOUT,
      });
    const help = run("--help");
    expectSpawnExit(help, 0);
    expect(help.stdout.toString()).toContain("Usage: jig install");
    expectSpawnExit(run("upgrade", "--jobs-only"), 0);
    expect(readFileSync(launcher, "utf8")).toBe(current);
  },
  jigTestTimeout(3),
);
