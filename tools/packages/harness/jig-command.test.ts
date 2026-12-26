// Scope: the `jig` command on PATH. Its script reaches the installed program
// only through the minimal launcher, whose copy the install writes under the
// Jig home; the embedded launcher is the launcher's own import closure; a file
// Jig did not write is never replaced; a script in the earlier launcher form
// is rewritten to this one.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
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
import { dirname, join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  LAUNCHER_CONFIG,
  LAUNCHER_ENTRY,
  LAUNCHER_FILES,
  launcherDirectory,
} from "../../../packages/harness/src/launcher-copy.ts";
import { LAUNCHER_SOURCES } from "../../../packages/harness/src/launcher-sources.ts";
import {
  commandPath,
  commandText,
  MARKER,
} from "../../../packages/harness/src/path-command.ts";
import {
  compareVersions,
  TESTED_BUN,
} from "../../../packages/harness/src/doctor-command.ts";
import {
  claudeLoaded,
  codexLoaded,
} from "../../../packages/harness/src/doctor-tool.ts";
import {
  installFor,
  installMachine,
  makeMachine,
  programOf,
  runAs,
} from "./jig-fixture.ts";
import { buildName } from "./release.ts";
import { releaseWith, startSuite, type Suite } from "./suite.ts";

const ROOT = resolve(import.meta.dir, "..", "..", "..");

/** The relative files `text` imports at run time (type-only imports are erased), by path under the root. */
function runtimeImports(file: string): string[] {
  const text = readFileSync(join(ROOT, file), "utf8");
  const found: string[] = [];
  const pattern =
    /^\s*(?:import|export)\s+(?!type\b)[\s\S]*?\bfrom\s+"(\.{1,2}\/[^"]+)"/gm;
  for (const match of text.matchAll(pattern))
    found.push(join(dirname(file), match[1] as string).replaceAll("\\", "/"));
  return found;
}

/** The launcher's import closure: every file it needs at run time, itself included. */
function closure(entry: string): string[] {
  const seen = new Set<string>();
  const visit = (file: string): void => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const next of runtimeImports(file)) visit(next);
  };
  visit(entry);
  return [...seen].sort();
}

test("the embedded launcher files are the launcher's import closure and its startup file, byte for byte", () => {
  expect([...LAUNCHER_FILES].sort()).toEqual(
    [...closure(LAUNCHER_ENTRY), LAUNCHER_CONFIG].sort(),
  );
  for (const name of LAUNCHER_FILES)
    expect(LAUNCHER_SOURCES[name], name).toBe(
      readFileSync(join(ROOT, name), "utf8"),
    );
});

describe("the script", () => {
  test("the command is ~/.local/bin/jig, and jig.cmd on Windows", () => {
    expect(commandPath("linux", "/h")).toBe("/h/.local/bin/jig");
    expect(commandPath("win32", "C:\\h")).toEndWith("jig.cmd");
  });

  test("it runs the minimal launcher with two separators and never the plugin or a checkout", () => {
    const text = commandText(
      "/bun dir/it's/bun",
      "/j/harness/launcher",
      "linux",
    );
    if (!text.ok) throw new Error(text.reason);
    expect(text.value).toBe(
      `#!/bin/sh\n# ${MARKER}; starts the installed jig harness through its launcher.\nexec '/bun dir/it'\\''s/bun' '--no-env-file' '--config=/j/harness/launcher/plugin/runtime/bunfig.toml' '/j/harness/launcher/plugin/runtime/standalone-harness.ts' '--' '--' "$@"\n`,
    );
    expect(text.value).not.toContain("launcher.ts");
    expect(text.value).not.toContain("--claude");
  });

  test("the batch file quotes each value, doubles its percent signs and passes the arguments", () => {
    const text = commandText("C:\\b 100%\\bun.exe", "C:\\j\\launcher", "win32");
    if (!text.ok) throw new Error(text.reason);
    expect(text.value).toContain('"C:\\b 100%%\\bun.exe"');
    expect(text.value).toContain(' "--" "--" %*');
    expect(text.value).toContain("\r\nsetlocal\r\n");
  });

  test("a value the script cannot carry is refused", () => {
    expect(commandText("/b\nun", "/d", "linux")).toMatchObject({ ok: false });
    expect(commandText("/b\0un", "/d", "linux")).toMatchObject({ ok: false });
    expect(commandText('C:\\b"un', "C:\\d", "win32")).toMatchObject({
      ok: false,
    });
  });

  test.skipIf(
    skipsOnWindows("git-bash", "the POSIX script runs under /bin/sh"),
  )(
    "under /bin/sh it hands every argument on exactly, spaces and separators included",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "jig-script-"));
      try {
        const bun = join(dir, "fake bun");
        writeFileSync(
          bun,
          '#!/bin/sh\nfor a in "$@"; do printf "[%s]" "$a"; done\n',
        );
        chmodSync(bun, 0o755);
        const text = commandText(bun, join(dir, "l"), "linux");
        if (!text.ok) throw new Error(text.reason);
        const script = join(dir, "jig");
        writeFileSync(script, text.value);
        const ran = Bun.spawnSync(["/bin/sh", script, "a b", "--", "c'd"], {
          stdout: "pipe",
          stderr: "pipe",
        });
        expectSpawnExit(ran, 0);
        expect(ran.stdout.toString()).toBe(
          `[--no-env-file][--config=${dir}/l/plugin/runtime/bunfig.toml][${dir}/l/plugin/runtime/standalone-harness.ts][--][--][a b][--][c'd]`,
        );
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

test("the doctor's version rule and the tool lists it reads", () => {
  expect(compareVersions("1.5.0", TESTED_BUN)).toBe(0);
  expect(compareVersions("1.4.9", TESTED_BUN)).toBe(-1);
  expect(compareVersions("1.10.0", "1.9.9")).toBe(1);
  expect(
    claudeLoaded([
      { id: "jig@jig", scope: "project", installPath: "/p" },
      { id: "jig@jig", scope: "user", installPath: "/cache/1", enabled: true },
    ]),
  ).toEqual({ directory: "/cache/1", enabled: true });
  expect(
    claudeLoaded([
      {
        id: "jig@jig",
        scope: "user",
        installPath: "/cache/1",
        readFromFolder: "/live",
      },
    ]),
  ).toEqual({ directory: "/live", enabled: false });
  expect(claudeLoaded([])).toBeNull();
  expect(
    codexLoaded(
      { installed: [{ pluginId: "jig@jig", version: "2.1.0", enabled: true }] },
      "/c",
    ),
  ).toEqual({
    directory: "/c/plugins/cache/jig/jig/2.1.0",
    enabled: true,
  });
  expect(codexLoaded({ installed: [] }, "/c")).toBeNull();
  // A listing of another shape says nothing of the plugin, so it is refused.
  expect(() => claudeLoaded({})).toThrow("did not print a list");
  expect(() => codexLoaded([], "/c")).toThrow("did not print its installed");
});

describe.skipIf(
  skipsOnWindows("file-system", "the installed files carry POSIX modes"),
)("the installed command", () => {
  let suite: Suite;
  beforeAll(async () => {
    suite = await startSuite();
  }, 600_000);
  afterAll(() => suite?.stop());

  const sh = (m: ReturnType<typeof makeMachine>, args: string[]) =>
    runAs(suite, m, "/bin/sh", [m.command, ...args], {}, m.work);

  test("the real script reaches the installed program through the launcher copy for help, gc, spaces and --", async () => {
    const m = makeMachine(suite, "path");
    await installMachine(suite, m);
    const copy = launcherDirectory(m.jigHome);
    for (const name of LAUNCHER_FILES)
      expect(existsSync(join(copy, name))).toBe(true);
    expect(readFileSync(m.command, "utf8")).toContain(
      join(copy, LAUNCHER_ENTRY),
    );
    const help = await sh(m, ["--help"]);
    expectSpawnExit(help, 0, "jig --help");
    expect(help.stdout).toContain(
      "jig doctor [--offline] [--json] [COMPONENT...]",
    );
    const gc = await sh(m, ["gc", "--json"]);
    expectSpawnExit(gc, 0, "jig gc --json");
    expect(JSON.parse(gc.stdout)).toHaveProperty("kinds");
    const spaced = await sh(m, ["a b"]);
    expectSpawnExit(spaced, 2, "an argument with a space");
    expect(spaced.stderr).toContain("`a b`");
    const separated = await sh(m, ["--", "x"]);
    expectSpawnExit(separated, 2, "an argument after --");
    expect(separated.stderr).toContain("`--`");
    const version = await sh(m, ["version"]);
    expectSpawnExit(version, 0, "jig version");
    expect(version.stdout).toContain("jig ");
  });

  test("a foreign file at the command's path refuses the install before anything is written", async () => {
    const m = makeMachine(suite, "foreign");
    mkdirSync(dirname(m.command), { recursive: true });
    writeFileSync(m.command, "#!/bin/sh\necho mine\n");
    const ran = await runAs(
      suite,
      m,
      join(suite.release, buildName()),
      installFor(suite, m, suite.release, ["--bun", m.bun]),
    );
    expectSpawnExit(ran, 2, "installing over a foreign file");
    expect(ran.stderr).toContain("Jig did not write it");
    expect(readFileSync(m.command, "utf8")).toBe("#!/bin/sh\necho mine\n");
    expect(existsSync(m.recordFile)).toBe(false);
  });

  test("--bun must be an absolute path outside every checkout", async () => {
    const m = makeMachine(suite, "bun-path");
    const attempt = (bun: string) =>
      runAs(
        suite,
        m,
        join(suite.release, buildName()),
        installFor(suite, m, suite.release, ["--bun", bun]),
      );
    expectSpawnExit(await attempt("bun"), 2, "a relative --bun");
    const inside = join(suite.checkout, "bun");
    writeFileSync(inside, "#!/bin/sh\n");
    chmodSync(inside, 0o755);
    const refused = await attempt(inside);
    expectSpawnExit(refused, 2, "a --bun inside a checkout");
    expect(refused.stderr).toContain("inside a git checkout");
    expect(existsSync(m.recordFile)).toBe(false);
  });

  test("a script in the earlier launcher form is rewritten, keeping its Bun", async () => {
    const m = makeMachine(suite, "earlier-form");
    await installMachine(suite, m, suite.release, []);
    expect(existsSync(m.command)).toBe(false);
    mkdirSync(dirname(m.command), { recursive: true });
    writeFileSync(
      m.command,
      `#!/bin/sh\n# ${MARKER}; runs the installed jig plugin through its launcher.\nexec '${m.bun}' '--no-env-file' '--config=/old/state/bunfig.toml' '/old/state/launcher.ts' '--codex=${m.agent}' '--' "$@"\n`,
    );
    const next = releaseWith(suite, "earlier-4", (manifest) => ({
      ...manifest,
      sequence: 4,
    }));
    const ran = await runAs(suite, m, programOf(m), [
      "upgrade",
      "--release",
      next,
      "--json",
    ]);
    expectSpawnExit(ran, 0, "upgrading with the earlier command in place");
    const text = readFileSync(m.command, "utf8");
    expect(text).toContain(join(launcherDirectory(m.jigHome), LAUNCHER_ENTRY));
    expect(text).toContain(`'${m.bun}'`);
    expect(text).not.toContain("launcher.ts'");
    const help = await sh(m, ["help", "doctor"]);
    expectSpawnExit(help, 0, "the rewritten script");
  });

  test("a trial install under another Jig home leaves the command alone unless --bun is given", async () => {
    const m = makeMachine(suite, "trial");
    const trial = join(m.home, "trial-jig");
    const ran = await runAs(
      suite,
      m,
      join(suite.release, buildName()),
      installFor(suite, m, suite.release),
      { JIG_HOME: trial },
    );
    expectSpawnExit(ran, 0, "a trial install");
    expect(existsSync(m.command)).toBe(false);
    expect(ran.stdout).toContain("jig command: skipped");
    expect(existsSync(join(m.codexHome, "hooks.json"))).toBe(false);
  });

  test("a trial install neither takes over nor removes another home's command, and one that owns the command removes it", async () => {
    const m = makeMachine(suite, "trial-owner");
    await installMachine(suite, m);
    const script = readFileSync(m.command, "utf8");
    const trial = { JIG_HOME: join(m.home, "trial-jig") };
    const inTrial = (program: string, args: string[]) =>
      runAs(suite, m, program, args, trial, m.work);
    const release = join(suite.release, buildName());

    const taking = await inTrial(
      release,
      installFor(suite, m, suite.release, ["--bun", m.bun]),
    );
    expectSpawnExit(taking, 2, "a trial install over the user's command");
    expect(taking.stderr).toContain("belongs to another Jig home");
    expect(existsSync(trial.JIG_HOME)).toBe(false);

    expectSpawnExit(
      await inTrial(release, installFor(suite, m, suite.release)),
      0,
      "a trial install beside it",
    );
    const removed = await inTrial(programOf(m), [
      "uninstall",
      "--machine",
      "--yes",
    ]);
    expectSpawnExit(removed, 0, "a trial uninstall");
    expect(removed.stdout).toContain("belongs to another Jig home and stays");
    expect(readFileSync(m.command, "utf8")).toBe(script);

    // With no command of the user's, a trial may own it, and then removes it.
    rmSync(m.command);
    expectSpawnExit(
      await inTrial(
        release,
        installFor(suite, m, suite.release, ["--bun", m.bun]),
      ),
      0,
    );
    expect(readFileSync(m.command, "utf8")).toContain(trial.JIG_HOME);
    expectSpawnExit(
      await inTrial(programOf(m), ["uninstall", "--machine", "--yes"]),
      0,
    );
    expect(existsSync(m.command)).toBe(false);
  });

  test("a command's place that cannot be read refuses the install before anything is written", async () => {
    const m = makeMachine(suite, "unreadable-place");
    writeFileSync(join(m.home, ".local"), "a file");
    const ran = await runAs(
      suite,
      m,
      join(suite.release, buildName()),
      installFor(suite, m, suite.release, ["--bun", m.bun]),
    );
    expectSpawnExit(ran, 2, "installing over a file");
    expect(ran.stderr).toContain("cannot be read");
    expect(existsSync(m.recordFile)).toBe(false);
  });
});
