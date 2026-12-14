import { expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../lib/test-helpers/fake-program.ts";
import {
  gitFixtureEnv,
  recordRelease,
  writeClaudeFake,
  writeManifest,
} from "../../../lib/test-helpers/release-record.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { copyTreeId } from "../released-copy.ts";

const POSIX = skipsOnWindows(
  "powershell",
  "modes, links and signals are POSIX",
);

/** Keeps launcher tests from reading the host's real Claude/Codex registries or Jig state. */
function isolatedEnv(
  root: string,
  extra: NodeJS.ProcessEnv = {},
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    HOME: root,
    USERPROFILE: root,
    JIG_HOME: join(root, ".jig"),
    CLAUDE_CONFIG_DIR: join(root, ".claude"),
    CLAUDE_CODE_PLUGIN_CACHE_DIR: undefined,
    CODEX_HOME: join(root, ".codex"),
    ...extra,
  };
}

/** A scratch directory, resolved so every path a child prints is the one a test names. */
function scratch(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), "released-copy-")));
}

/**
 * A plugin copy whose `jig.ts` logs each run of the job and answers the
 * scheduled upgrade as unchanged, with Claude Code's bookkeeping folder at its top.
 */
function pluginCopy(root: string, name: string, log: string): string {
  const directory = join(root, name);
  mkdirSync(join(directory, "gc"), { recursive: true });
  mkdirSync(join(directory, ".in_use"));
  writeFileSync(join(directory, ".in_use", "4242"), "");
  writeFileSync(join(directory, "gc", "bunfig.toml"), "");
  writeFileSync(
    join(directory, "jig.ts"),
    `const fs = require("node:fs");
if (process.argv[2] === "upgrade") console.log(JSON.stringify({ outcome: "unchanged", detail: "current", at: "x" }));
else fs.appendFileSync(${JSON.stringify(log)}, ${JSON.stringify(name)} + " " + process.argv.slice(2).join(" ") + "\\n");
`,
  );
  writeManifest(directory, "1.2.3");
  return realpathSync(directory);
}

/** A finished launcher run. */
interface Spawned {
  exitCode: number | null;
  stdout: Buffer;
  stderr: Buffer;
}

interface Scene {
  root: string;
  log: string;
  copy: string;
  clone: string;
  /** The folder holding the launcher, whose `refusal.json` the launcher writes. */
  launcherDirectory: string;
  /** The file naming the copy the fake `claude` reports installed. */
  current: string;
  /** Runs the launcher for `gc --scheduled`, as a timer does unless `role` says otherwise. */
  start(role?: string): Spawned;
  refusal(): {
    code: string;
    reason: string;
    copy: string;
    job: string[];
    at: string;
  };
  runs(): string[];
}

/**
 * An installed launcher, a copy and a `claude` that names it. The marketplace
 * clone holds the copy as a release channel commit, or with `channel: false`
 * as a plain source commit with no trailer, as one pinned at a tag holds it.
 */
function scene(channel = true): Scene {
  const root = scratch();
  const log = join(root, "runs.log");
  writeFileSync(log, "");
  const copy = pluginCopy(root, "copy", log);
  const clone = join(root, "clone");
  recordRelease(clone, copy, undefined, channel);
  const launcherDirectory = join(root, "launcher");
  mkdirSync(launcherDirectory);
  for (const name of ["launcher.ts", "released-copy.ts", "bunfig.toml"])
    copyFileSync(
      resolve(import.meta.dir, "..", name),
      join(launcherDirectory, name),
    );
  const current = join(root, "current");
  writeFileSync(current, copy);
  const claude = join(root, "claude");
  writeClaudeFake(claude, {
    install: `readFileSync(${JSON.stringify(current)}, "utf8")`,
    clone,
  });
  const refusalFile = join(launcherDirectory, "refusal.json");
  return {
    root,
    log,
    copy,
    clone,
    launcherDirectory,
    current,
    start: (role) =>
      Bun.spawnSync(
        [
          process.execPath,
          "--no-env-file",
          `--config=${join(launcherDirectory, "bunfig.toml")}`,
          join(launcherDirectory, "launcher.ts"),
          `--claude=${claude}`,
          "--",
          "gc",
          "--scheduled",
        ],
        {
          env: isolatedEnv(root, { JIG_LAUNCHER_ROLE: role }),
          stdout: "pipe",
          stderr: "pipe",
          timeout: 60_000,
        },
      ),
    refusal: () => JSON.parse(readFileSync(refusalFile, "utf8")),
    runs: () => readFileSync(log, "utf8").split("\n").filter(Boolean),
  };
}

/** What a refused launch printed on stderr. */
function stderrOf(result: Spawned): string {
  return result.stderr.toString();
}

test.skipIf(POSIX)(
  "a copy's tree id is the one git writes for the same files, bookkeeping aside",
  () => {
    const root = scratch();
    const copy = join(root, "copy");
    mkdirSync(join(copy, "bin"), { recursive: true });
    mkdirSync(join(copy, "a"));
    mkdirSync(join(copy, "empty", "deeper"), { recursive: true });
    mkdirSync(join(copy, ".in_use"));
    writeFileSync(join(copy, ".in_use", "1"), "busy");
    writeFileSync(join(copy, ".orphaned_at"), "1");
    writeFileSync(join(copy, "a", "inner.ts"), "inner\n");
    // `a.b` sorts before the directory `a`, which sorts as `a/`.
    writeFileSync(join(copy, "a.b"), "dotted\n");
    writeFileSync(join(copy, "bin", "tool"), "#!/bin/sh\n");
    chmodSync(join(copy, "bin", "tool"), 0o755);
    writeFileSync(join(copy, "bin", "plain"), "text\n");
    writeFileSync(join(copy, "caf\u00e9.txt"), "unicode\n");
    symlinkSync("bin/tool", join(copy, "link"));
    symlinkSync("missing-target", join(copy, "dangling"));
    writeManifest(copy, "3.0.0");
    const clone = join(root, "clone");
    recordRelease(clone, copy);
    const expected = Bun.spawnSync(["git", "rev-parse", "HEAD:plugin"], {
      cwd: clone,
      env: gitFixtureEnv(),
      stdout: "pipe",
      stderr: "pipe",
    });
    expectSpawnExit(expected, 0);
    expect(copyTreeId(copy)).toBe(expected.stdout.toString().trim());
    // The bookkeeping is no part of a release, and a change anywhere is.
    writeFileSync(join(copy, ".in_use", "2"), "another");
    expect(copyTreeId(copy)).toBe(expected.stdout.toString().trim());
    chmodSync(join(copy, "bin", "plain"), 0o755);
    expect(copyTreeId(copy)).not.toBe(expected.stdout.toString().trim());
  },
);

test.skipIf(POSIX)("a released copy runs the job", () => {
  const s = scene();
  expectSpawnExit(s.start(), 0);
  expect(s.runs()).toEqual(["copy gc --scheduled"]);
  expect(existsSync(join(s.launcherDirectory, "refusal.json"))).toBe(false);
});

test.skipIf(POSIX)(
  "a copy with one byte changed is refused as modified, and nothing of it runs",
  () => {
    const s = scene();
    appendFileSync(join(s.copy, "jig.ts"), " ");
    const result = s.start();
    expectSpawnExit(result, 1);
    expect(stderrOf(result)).toContain("jig launcher: refused modified-copy: ");
    expect(s.runs()).toEqual([]);
    const record = s.refusal();
    expect(record).toMatchObject({
      code: "modified-copy",
      copy: s.copy,
      job: ["gc", "--scheduled"],
    });
    expect(record.reason).toContain("1.2.3");
    expect(record.reason).toContain(copyTreeId(s.copy));
    expect(record.at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  },
);

test.skipIf(POSIX)(
  "a file added to a released copy is refused as modified",
  () => {
    const s = scene();
    writeFileSync(join(s.copy, "extra.ts"), "console.log('added');\n");
    expectSpawnExit(s.start(), 1);
    expect(s.refusal().code).toBe("modified-copy");
    expect(s.runs()).toEqual([]);
  },
);

test.skipIf(POSIX)(
  "a copy whose version no release records has no release record",
  () => {
    const s = scene();
    writeManifest(s.copy, "9.9.9");
    const result = s.start();
    expectSpawnExit(result, 1);
    expect(stderrOf(result)).toContain("refused no-release-record");
    expect(s.refusal().reason).toContain("jig upgrade");
    expect(s.runs()).toEqual([]);
  },
);

test.skipIf(POSIX)(
  "a marketplace that is not a git clone holds no release record",
  () => {
    const s = scene();
    rmSync(join(s.clone, ".git"), { recursive: true });
    expectSpawnExit(s.start(), 1);
    expect(s.refusal().code).toBe("no-release-record");
    expect(s.refusal().reason).toContain("not a git clone");
  },
);

test.skipIf(POSIX)(
  "a plugin loaded in place from a local folder is refused, not a release",
  () => {
    const s = scene();
    const claude = join(s.root, "in-place-claude");
    writeFakeProgram(
      claude,
      `#!/usr/bin/env bun\nconsole.log(JSON.stringify([{ id: "jig@jig", scope: "user", installPath: "/cache/none", readFromFolder: ${JSON.stringify(s.copy)} }]));\n`,
    );
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        `--config=${join(s.launcherDirectory, "bunfig.toml")}`,
        join(s.launcherDirectory, "launcher.ts"),
        `--claude=${claude}`,
        "--",
        "gc",
        "--scheduled",
      ],
      {
        env: isolatedEnv(s.root),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      },
    );
    expectSpawnExit(result, 1);
    expect(stderrOf(result)).toContain("refused loaded-in-place");
    expect(s.refusal().code).toBe("loaded-in-place");
    expect(s.runs()).toEqual([]);
  },
);

test.skipIf(POSIX)(
  "a copy that cannot be read is refused as unverifiable",
  () => {
    const s = scene();
    rmSync(join(s.copy, ".claude-plugin", "plugin.json"));
    expectSpawnExit(s.start(), 1);
    const record = s.refusal();
    expect(record.code).toBe("unverifiable");
    expect(record.reason).toContain("plugin.json");
    expect(s.runs()).toEqual([]);
  },
);

test.skipIf(POSIX)(
  "the jig command's launch is not checked; a woken tick is",
  () => {
    const s = scene();
    appendFileSync(join(s.copy, "jig.ts"), " ");
    expectSpawnExit(s.start("command"), 0);
    expect(s.runs()).toEqual(["copy gc --scheduled"]);
    expect(existsSync(join(s.launcherDirectory, "refusal.json"))).toBe(false);
    expectSpawnExit(s.start("wake"), 1);
    expect(s.refusal().code).toBe("modified-copy");
    expect(s.runs()).toEqual(["copy gc --scheduled"]);
  },
);

test.skipIf(POSIX)("a verified run removes an earlier refusal", () => {
  const s = scene();
  const jig = join(s.copy, "jig.ts");
  const released = readFileSync(jig, "utf8");
  writeFileSync(jig, `${released} `);
  expectSpawnExit(s.start(), 1);
  expect(existsSync(join(s.launcherDirectory, "refusal.json"))).toBe(true);
  writeFileSync(jig, released);
  expectSpawnExit(s.start(), 0);
  expect(existsSync(join(s.launcherDirectory, "refusal.json"))).toBe(false);
  expect(s.runs()).toEqual(["copy gc --scheduled"]);
});

test.skipIf(POSIX)(
  "the copy an upgrade moves the job to is checked before the job runs",
  () => {
    const s = scene();
    const tampered = pluginCopy(s.root, "tampered", s.log);
    appendFileSync(join(tampered, "jig.ts"), " ");
    // The released copy's scheduled upgrade installs the tampered one.
    writeFileSync(
      join(s.copy, "jig.ts"),
      `const fs = require("node:fs");
if (process.argv[2] === "upgrade") { fs.writeFileSync(${JSON.stringify(s.current)}, ${JSON.stringify(tampered)}); console.log(JSON.stringify({ outcome: "updated", detail: "moved", at: "x" })); }
else fs.appendFileSync(${JSON.stringify(s.log)}, "copy " + process.argv.slice(2).join(" ") + "\\n");
`,
    );
    recordRelease(s.clone, s.copy);
    const result = s.start();
    expectSpawnExit(result, 1);
    expect(stderrOf(result)).toContain("refused modified-copy");
    expect(s.refusal().copy).toBe(tampered);
    expect(s.runs()).toEqual([]);
  },
);

test.skipIf(POSIX)(
  "a marketplace pinned at a source commit, with no release trailer, runs the copy it holds",
  () => {
    const s = scene(false);
    expectSpawnExit(s.start(), 0);
    expect(s.runs()).toEqual(["copy gc --scheduled"]);
    expect(existsSync(join(s.launcherDirectory, "refusal.json"))).toBe(false);
  },
);

test.skipIf(POSIX)(
  "a pinned marketplace refuses a copy that is not the tree it holds",
  () => {
    const s = scene(false);
    appendFileSync(join(s.copy, "jig.ts"), " ");
    expectSpawnExit(s.start(), 1);
    const record = s.refusal();
    expect(record.code).toBe("modified-copy");
    expect(record.reason).toContain(copyTreeId(s.copy));
    expect(record.reason).toContain("1.2.3");
    expect(record.reason).toContain(headTree(s.clone));
    expect(s.runs()).toEqual([]);
  },
);

/** The tree id of the clone's current `plugin` folder. */
function headTree(clone: string): string {
  const result = Bun.spawnSync(["git", "rev-parse", "HEAD:plugin"], {
    cwd: clone,
    env: gitFixtureEnv(),
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, 0);
  return result.stdout.toString().trim();
}

/** Moves the marketplace on: a later source commit whose plugin folder is a different copy, version `version`. */
function moveMarketplaceOn(s: Scene, version: string): void {
  const next = pluginCopy(s.root, "next", s.log);
  writeManifest(next, version);
  recordRelease(s.clone, next, version, false);
}

test.skipIf(POSIX)(
  "a full clone whose channel moved past the installed version still runs the copy a commit records",
  () => {
    const s = scene();
    moveMarketplaceOn(s, "1.2.4");
    expectSpawnExit(s.start(), 0);
    expect(s.runs()).toEqual(["copy gc --scheduled"]);
  },
);

test.skipIf(POSIX)(
  "a copy that differs from the current commit and from every recorded tree is refused as modified",
  () => {
    const s = scene();
    moveMarketplaceOn(s, "1.2.4");
    appendFileSync(join(s.copy, "jig.ts"), " ");
    expectSpawnExit(s.start(), 1);
    const record = s.refusal();
    expect(record.code).toBe("modified-copy");
    expect(record.reason).toContain("its current commit");
    expect(record.reason).toContain("a commit recording 1.2.3");
    expect(s.runs()).toEqual([]);
  },
);

test.skipIf(POSIX)(
  "a marketplace that moved past the copy without a record of its version has no release record",
  () => {
    const s = scene(false);
    moveMarketplaceOn(s, "2.0.0");
    const result = s.start();
    expectSpawnExit(result, 1);
    const record = s.refusal();
    expect(record.code).toBe("no-release-record");
    expect(record.reason).toContain("holds version 2.0.0 now");
    expect(record.reason).toContain("newest 5000 commits");
    expect(s.runs()).toEqual([]);
  },
);

test.skipIf(POSIX)(
  "a clone git cannot read is unverifiable, with git's own message, not a missing record",
  () => {
    const s = scene();
    const tree = Bun.spawnSync(["git", "rev-parse", "HEAD^{tree}"], {
      cwd: s.clone,
      env: gitFixtureEnv(),
      stdout: "pipe",
      stderr: "pipe",
    })
      .stdout.toString()
      .trim();
    rmSync(join(s.clone, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
    expectSpawnExit(s.start(), 1);
    const record = s.refusal();
    expect(record.code).toBe("unverifiable");
    expect(record.reason).toContain("git ls-tree");
    expect(s.runs()).toEqual([]);
  },
);

test.skipIf(POSIX)(
  "git runs without the launcher's own repository, index or configuration variables",
  () => {
    const s = scene();
    const elsewhere = join(s.root, "elsewhere");
    mkdirSync(elsewhere);
    const result = Bun.spawnSync(
      [
        process.execPath,
        "--no-env-file",
        `--config=${join(s.launcherDirectory, "bunfig.toml")}`,
        join(s.launcherDirectory, "launcher.ts"),
        `--claude=${join(s.root, "claude")}`,
        "--",
        "gc",
        "--scheduled",
      ],
      {
        env: isolatedEnv(s.root, {
          GIT_DIR: elsewhere,
          GIT_INDEX_FILE: join(elsewhere, "index"),
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "core.bare",
          GIT_CONFIG_VALUE_0: "nonsense",
          GIT_OBJECT_DIRECTORY: elsewhere,
        }),
        stdout: "pipe",
        stderr: "pipe",
        timeout: 60_000,
      },
    );
    expectSpawnExit(result, 0);
    expect(s.runs()).toEqual(["copy gc --scheduled"]);
  },
);

// macOS file systems refuse a file name that is not UTF-8.
test.skipIf(POSIX || process.platform === "darwin")(
  "a copy's tree id is exact for a file name that is not UTF-8",
  () => {
    const root = scratch();
    const copy = join(root, "copy");
    mkdirSync(copy);
    const odd = Buffer.concat([
      Buffer.from(`${copy}/b`),
      Buffer.from([0xff, 0xfe]),
      Buffer.from(".txt"),
    ]);
    writeFileSync(odd, "odd name\n");
    writeFileSync(join(copy, "plain.txt"), "plain\n");
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(
        [
          "git",
          `--git-dir=${join(root, "repo.git")}`,
          `--work-tree=${copy}`,
          ...args,
        ],
        {
          env: gitFixtureEnv(),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      expectSpawnExit(result, 0, `git ${args.join(" ")}`);
      return result.stdout.toString().trim();
    };
    git("init", "--quiet");
    git("add", "--all");
    expect(copyTreeId(copy)).toBe(git("write-tree"));
  },
);

test.skipIf(POSIX)(
  "the copy is checked again after the scheduled upgrade, whatever the upgrade reports",
  () => {
    const s = scene();
    // The upgrade says nothing changed, and rewrites the copy it ran from.
    writeFileSync(
      join(s.copy, "jig.ts"),
      `const fs = require("node:fs");
if (process.argv[2] === "upgrade") { fs.appendFileSync(__filename, " "); console.log(JSON.stringify({ outcome: "unchanged", detail: "current", at: "x" })); }
else fs.appendFileSync(${JSON.stringify(s.log)}, "copy " + process.argv.slice(2).join(" ") + "\\n");
`,
    );
    recordRelease(s.clone, s.copy);
    const result = s.start();
    expectSpawnExit(result, 1);
    expect(s.refusal().code).toBe("modified-copy");
    expect(s.runs()).toEqual([]);
  },
);

test.skipIf(POSIX)(
  "a version a rollback withdrew is refused, though a commit records it",
  () => {
    const s = scene();
    moveMarketplaceOn(s, "1.2.2");
    const withdrawn = Bun.spawnSync(
      [
        "git",
        "-c",
        "user.name=Jig Test",
        "-c",
        "user.email=test@example.invalid",
        "commit",
        "--quiet",
        "--allow-empty",
        "--message",
        "Roll back\n\nJig-Version: 1.2.2\nJig-Withdrawn: 1.2.3",
      ],
      { cwd: s.clone, env: gitFixtureEnv(), stdout: "pipe", stderr: "pipe" },
    );
    expectSpawnExit(withdrawn, 0);
    expectSpawnExit(s.start(), 1);
    expect(s.refusal().code).toBe("no-release-record");
    expect(s.refusal().reason).toContain("withdrew version 1.2.3");
    expect(s.runs()).toEqual([]);
  },
);

test.skipIf(POSIX)(
  "a marketplace registered from a local folder records no release",
  () => {
    const s = scene();
    writeFakeProgram(
      join(s.root, "claude"),
      `#!/usr/bin/env bun
if (process.argv[3] === "marketplace") console.log(JSON.stringify([{ name: "jig", source: "directory", installLocation: ${JSON.stringify(s.clone)} }]));
else console.log(JSON.stringify([{ id: "jig@jig", scope: "user", installPath: ${JSON.stringify(s.copy)} }]));
`,
    );
    expectSpawnExit(s.start(), 1);
    expect(s.refusal().reason).toContain("a local folder, not a Git source");
    expect(s.runs()).toEqual([]);
  },
);

test.skipIf(POSIX)(
  "a copy whose manifest names another version than the tool reports is refused",
  () => {
    const s = scene();
    writeFakeProgram(
      join(s.root, "claude"),
      `#!/usr/bin/env bun
console.log(JSON.stringify([{ id: "jig@jig", scope: "user", version: "1.2.4", installPath: ${JSON.stringify(s.copy)} }]));
`,
    );
    expectSpawnExit(s.start(), 1);
    expect(s.refusal().code).toBe("modified-copy");
    expect(s.refusal().reason).toContain("reports 1.2.4 installed");
  },
);

test.skipIf(POSIX)(
  "a manifest that is not a regular file is refused without being read",
  () => {
    const s = scene();
    const manifest = join(s.copy, ".claude-plugin", "plugin.json");
    rmSync(manifest);
    symlinkSync("/dev/zero", manifest);
    expectSpawnExit(s.start(), 1);
    expect(s.refusal().reason).toContain("not a regular manifest file");
  },
);

test.skipIf(POSIX)(
  "an upgrade that reports nothing changed still runs the copy now installed",
  () => {
    const s = scene();
    const next = pluginCopy(s.root, "next", s.log);
    writeFileSync(
      join(s.copy, "jig.ts"),
      `const fs = require("node:fs");
if (process.argv[2] === "upgrade") { fs.writeFileSync(${JSON.stringify(s.current)}, ${JSON.stringify(next)}); console.log(JSON.stringify({ outcome: "withheld", detail: "another job's", at: "x" })); }
`,
    );
    recordRelease(s.clone, s.copy);
    recordRelease(s.clone, next);
    expectSpawnExit(s.start(), 0);
    expect(s.runs()).toEqual(["next gc --scheduled"]);
  },
);
