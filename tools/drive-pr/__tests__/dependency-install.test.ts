import { afterEach, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";

const script = join(
  import.meta.dir,
  "../../../packages/harness/src/skills/drive-pr/dependency-install.ts",
);
const installCommand = "bun install-fixture.ts";
const tempRoots: string[] = [];
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/^(GIT_|JIG_|DRIVE_PR_)/.test(key),
  ),
);

afterEach(() => {
  for (const dir of tempRoots.splice(0))
    rmSync(dir, { force: true, recursive: true });
});

function git(cwd: string, args: string[], code = 0): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, code);
  return result.stdout.toString().trim();
}

function fixture(): string {
  const cwd = mkdtempSync(join(tmpdir(), "jig-dependency-install-"));
  tempRoots.push(cwd);
  git(cwd, ["init", "-b", "topic"]);
  git(cwd, ["config", "user.name", "Test"]);
  git(cwd, ["config", "user.email", "test@example.test"]);
  git(cwd, ["config", "commit.gpgsign", "false"]);
  mkdirSync(join(cwd, ".config"));
  writeFileSync(
    join(cwd, ".config/jig.yaml"),
    `drive:
  dependency_install:
    bun.lock: ${installCommand}
`,
  );
  writeFileSync(
    join(cwd, "install-fixture.ts"),
    `import { copyFileSync } from "node:fs";
copyFileSync("bun.lock", "installed-version");
`,
  );
  writeFileSync(join(cwd, "bun.lock"), "old");
  writeFileSync(join(cwd, "package.json"), "{}");
  writeFileSync(join(cwd, "example.txt"), "initial");
  git(cwd, ["add", "."]);
  git(cwd, ["commit", "-qm", "initial"]);
  return cwd;
}

function baseChange(cwd: string, name: string, contents: string): string {
  const before = git(cwd, ["rev-parse", "HEAD"]);
  git(cwd, ["switch", "-qc", "base"]);
  writeFileSync(join(cwd, name), contents);
  git(cwd, ["add", "."]);
  git(cwd, ["commit", "-qm", "base updated"]);
  git(cwd, ["switch", "-q", "topic"]);
  return before;
}

function refresh(cwd: string, args: string[], code = 0, extraEnv = {}) {
  const result = Bun.spawnSync(scriptArgv(script, ...args), {
    cwd,
    env: { ...env, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(result, code);
  return JSON.parse(result.stdout.toString());
}

function workspaceFixture(workspace: string, manifest = "{}") {
  const cwd = fixture();
  rmSync(join(cwd, "bun.lock"));
  writeFileSync(
    join(cwd, ".config/jig.yaml"),
    "drive:\n  dependency_install:\n    pnpm-lock.yaml: 'bun -e 0 -- pnpm'\n    yarn.lock: 'bun -e 0 -- yarn'\n    bun.lock: 'bun -e 0 -- bun'\n",
  );
  writeFileSync(join(cwd, workspace ? "pnpm-lock.yaml" : "yarn.lock"), "lock");
  writeFileSync(join(cwd, "package.json"), manifest);
  if (workspace) writeFileSync(join(cwd, "pnpm-workspace.yaml"), workspace);
  mkdirSync(join(cwd, "tools/subpkg"), { recursive: true });
  writeFileSync(join(cwd, "tools/subpkg/bun.lock"), "lock");
  writeFileSync(join(cwd, "tools/subpkg/package.json"), "{}");
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-qm", "workspace"]);
  return cwd;
}

function addWorkspacePackage(cwd: string, directory: string, message: string) {
  mkdirSync(join(cwd, directory), { recursive: true });
  writeFileSync(join(cwd, directory, "bun.lock"), "lock");
  writeFileSync(join(cwd, directory, "package.json"), "{}");
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-qm", message]);
}

function expectInstalls(cwd: string, before: string, installs: unknown[]) {
  git(cwd, ["merge", "-q", "--no-ff", "base"]);
  expect(refresh(cwd, ["--before", before]).installs).toEqual(installs);
}

for (const rootLockChanges of [true, false])
  it(`attributes a pnpm workspace member to its root (root lock changed: ${rootLockChanges})`, () => {
    const cwd = workspaceFixture("packages:\n  - 'tools/*'\n");
    const before = baseChange(
      cwd,
      "tools/subpkg/package.json",
      '{"dependencies":{"shared":"workspace:*","pkg":"catalog:"}}',
    );
    if (rootLockChanges) {
      git(cwd, ["switch", "-q", "base"]);
      writeFileSync(join(cwd, "pnpm-lock.yaml"), "new lock");
      git(cwd, ["commit", "-qam", "lock"]);
      git(cwd, ["switch", "-q", "topic"]);
    }
    expectInstalls(cwd, before, [
      { command: "bun -e 0 -- pnpm", cwd: ".", exitCode: 0 },
    ]);
  });

for (const [workspace, manifest, expected] of [
  ["packages:\n  - 'tools/*'\n  - '!tools/subpkg'\n", "{}", "tools/subpkg"],
  ["", '{"workspaces":{"packages":["tools/*"]}}', "."],
  ["packages:\n  - 'other/*'\n", "{}", "tools/subpkg"],
] as const)
  it(`respects workspace membership for ${workspace || "package.json"}`, () => {
    const cwd = workspaceFixture(workspace, manifest);
    const before = baseChange(
      cwd,
      "tools/subpkg/package.json",
      '{"name":"changed"}',
    );
    expectInstalls(cwd, before, [
      {
        command: expected === "." ? "bun -e 0 -- yarn" : "bun -e 0 -- bun",
        cwd: expected,
        exitCode: 0,
      },
    ]);
  });

it.skipIf(
  skipsOnWindows("file-system", "fixture uses an executable shell script"),
)(
  "runs the default frozen installs for the workspace and independent package",
  () => {
    const cwd = workspaceFixture("packages:\n  - 'tools/*'\n");
    writeFileSync(join(cwd, ".config/jig.yaml"), "{}");
    mkdirSync(join(cwd, "standalone"));
    writeFileSync(join(cwd, "standalone/bun.lock"), "lock");
    writeFileSync(join(cwd, "standalone/package.json"), "{}");
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-qm", "use default installs"]);
    const before = baseChange(
      cwd,
      "tools/subpkg/package.json",
      '{"dependencies":{"shared":"workspace:*","pkg":"catalog:"}}',
    );
    git(cwd, ["switch", "-q", "base"]);
    writeFileSync(join(cwd, "pnpm-lock.yaml"), "new lock");
    writeFileSync(
      join(cwd, "standalone/package.json"),
      '{"name":"standalone"}',
    );
    git(cwd, ["commit", "-qam", "refresh dependencies"]);
    git(cwd, ["switch", "-q", "topic"]);
    const bin = mkdtempSync(join(tmpdir(), "jig-install-bin-"));
    tempRoots.push(bin);
    for (const manager of ["pnpm", "bun"]) {
      writeFileSync(
        join(bin, manager),
        '#!/bin/sh\nif [ "$1" != install ]; then exec "$TEST_REAL_BUN" "$@"; fi\n[ "$#" -eq 2 ] && [ "$2" = --frozen-lockfile ]\n',
      );
      chmodSync(join(bin, manager), 0o755);
    }
    git(cwd, ["merge", "-q", "--no-ff", "base"]);
    expect(
      refresh(cwd, ["--before", before], 0, {
        PATH: `${bin}:${env.PATH}`,
        TEST_REAL_BUN: process.execPath,
      }).installs,
    ).toEqual([
      { command: "pnpm install --frozen-lockfile", cwd: ".", exitCode: 0 },
      {
        command: "bun install --frozen-lockfile",
        cwd: "standalone",
        exitCode: 0,
      },
    ]);
  },
);

for (const [description, workspace, setup, path, contents] of [
  [
    "routes a changed nested lockfile to its workspace root",
    "packages:\n  - './tools//*/'\n",
    undefined,
    "tools/subpkg/bun.lock",
    "new lock",
  ],
  [
    "includes the directory named before a pnpm globstar",
    "packages:\n  - 'tools/**'\n",
    (cwd: string) =>
      addWorkspacePackage(cwd, "tools", "workspace package at globstar root"),
    "tools/package.json",
    '{"name":"tools"}',
  ],
] as const)
  it(description, () => {
    const cwd = workspaceFixture(workspace);
    setup?.(cwd);
    const before = baseChange(cwd, path, contents);
    expectInstalls(cwd, before, [
      { command: "bun -e 0 -- pnpm", cwd: ".", exitCode: 0 },
    ]);
  });

it("keeps a hidden package independent under a pnpm wildcard", () => {
  const cwd = workspaceFixture("packages:\n  - 'tools/*'\n");
  addWorkspacePackage(cwd, "tools/.hidden", "hidden package");
  const before = baseChange(cwd, "tools/.hidden/bun.lock", "new lock");
  expectInstalls(cwd, before, [
    { command: "bun -e 0 -- bun", cwd: "tools/.hidden", exitCode: 0 },
  ]);
});

for (const [pattern, member] of [
  ["packages:\n  - 'tools/.hidden'\n", "tools/.hidden"],
  ["packages:\n  - '.hidden/*'\n", ".hidden/pkg"],
] as const)
  it(`keeps an explicitly included hidden member owned after its manifest is deleted (${member})`, () => {
    const cwd = workspaceFixture(pattern);
    addWorkspacePackage(cwd, member, "hidden package");
    const before = git(cwd, ["rev-parse", "HEAD"]);
    git(cwd, ["switch", "-qc", "base"]);
    rmSync(join(cwd, member, "package.json"));
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-qm", "remove hidden member manifest"]);
    git(cwd, ["switch", "-q", "topic"]);
    expectInstalls(cwd, before, [
      { command: "bun -e 0 -- pnpm", cwd: ".", exitCode: 0 },
    ]);
  });

it("does not grant workspace membership to a path that never held a manifest", () => {
  const cwd = workspaceFixture("packages:\n  - 'tools/*'\n");
  const before = git(cwd, ["rev-parse", "HEAD"]);
  git(cwd, ["switch", "-qc", "base"]);
  mkdirSync(join(cwd, "tools/never"), { recursive: true });
  writeFileSync(join(cwd, "tools/never/bun.lock"), "lock");
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-qm", "add a lockfile without a manifest"]);
  git(cwd, ["switch", "-q", "topic"]);
  expectInstalls(cwd, before, [
    { command: "bun -e 0 -- bun", cwd: "tools/never", exitCode: 0 },
  ]);
});

for (const declaration of ["package.json", "pnpm-workspace.yaml"] as const)
  it.skipIf(
    skipsOnWindows(
      "file-system",
      "git tracks symlinks only where the file system supports them",
    ),
  )(`resolves a tracked symlinked ${declaration}`, () => {
    const cwd =
      declaration === "package.json"
        ? workspaceFixture("", '{"workspaces":["tools/*"]}')
        : workspaceFixture("packages:\n  - 'tools/*'\n");
    const target =
      declaration === "package.json" ? "workspace.json" : "workspace.yaml";
    const contents =
      declaration === "package.json"
        ? '{"workspaces":["tools/*"]}'
        : "packages:\n  - 'tools/*'\n";
    rmSync(join(cwd, declaration));
    writeFileSync(join(cwd, target), contents);
    symlinkSync(target, join(cwd, declaration));
    git(cwd, ["add", "-A"]);
    git(cwd, ["commit", "-qm", `symlink ${declaration}`]);
    const before = baseChange(
      cwd,
      "tools/subpkg/package.json",
      '{"name":"changed"}',
    );
    expectInstalls(cwd, before, [
      {
        command:
          declaration === "package.json"
            ? "bun -e 0 -- yarn"
            : "bun -e 0 -- pnpm",
        cwd: ".",
        exitCode: 0,
      },
    ]);
  });

it.skipIf(
  skipsOnWindows(
    "file-system",
    "git tracks symlinks only where the file system supports them",
  ),
)("reports a symlinked workspace declaration whose target is missing", () => {
  const cwd = workspaceFixture("", '{"workspaces":["tools/*"]}');
  rmSync(join(cwd, "package.json"));
  symlinkSync("missing-workspace.json", join(cwd, "package.json"));
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-qm", "broken workspace declaration"]);
  const before = baseChange(
    cwd,
    "tools/subpkg/package.json",
    '{"name":"changed"}',
  );
  git(cwd, ["merge", "-q", "--no-ff", "base"]);
  expect(refresh(cwd, ["--before", before], 2)).toMatchObject({
    outcome: "error",
    reason: expect.stringContaining("cannot read workspace input package.json"),
  });
});

it("uses pnpm workspace declarations in preference to package.json", () => {
  const cwd = workspaceFixture(
    "packages:\n  - 'other/*'\n",
    '{"workspaces":["tools/*"]}',
  );
  const before = baseChange(
    cwd,
    "tools/subpkg/package.json",
    '{"name":"changed"}',
  );
  expectInstalls(cwd, before, [
    { command: "bun -e 0 -- bun", cwd: "tools/subpkg", exitCode: 0 },
  ]);
});

it("rejects malformed workspace declarations instead of installing nested packages", () => {
  const cwd = workspaceFixture("packages: tools/*\n");
  const before = baseChange(
    cwd,
    "tools/subpkg/package.json",
    '{"name":"changed"}',
  );
  git(cwd, ["merge", "-q", "--no-ff", "base"]);
  expect(refresh(cwd, ["--before", before], 2)).toMatchObject({
    outcome: "error",
    reason: expect.stringContaining("packages must be an array of strings"),
  });
});

for (const [description, manifest] of [
  ["a string", '{"workspaces":"tools/*"}'],
  ["an empty object", '{"workspaces":{}}'],
  ["null", '{"workspaces":null}'],
  ["a null package list", '{"workspaces":{"packages":null}}'],
] as const)
  it(`rejects package.json with ${description} for workspaces`, () => {
    const cwd = workspaceFixture("", manifest);
    const before = baseChange(
      cwd,
      "tools/subpkg/package.json",
      '{"name":"changed"}',
    );
    git(cwd, ["merge", "-q", "--no-ff", "base"]);
    expect(refresh(cwd, ["--before", before], 2)).toMatchObject({
      outcome: "error",
      reason: expect.stringContaining("workspaces"),
    });
  });

it("reports JSON parser diagnostics for malformed workspace manifests", () => {
  const cwd = workspaceFixture("", "{");
  const before = baseChange(
    cwd,
    "tools/subpkg/package.json",
    '{"name":"changed"}',
  );
  git(cwd, ["merge", "-q", "--no-ff", "base"]);
  expect(refresh(cwd, ["--before", before], 2)).toMatchObject({
    outcome: "error",
    reason: expect.stringContaining("cannot parse package.json:"),
  });
});

it("refreshes the enclosing workspace after a member manifest is deleted", () => {
  const cwd = workspaceFixture("packages:\n  - 'tools/*'\n");
  const before = git(cwd, ["rev-parse", "HEAD"]);
  git(cwd, ["switch", "-qc", "base"]);
  rmSync(join(cwd, "tools/subpkg/package.json"));
  git(cwd, ["add", "-A"]);
  git(cwd, ["commit", "-qm", "remove workspace member manifest"]);
  git(cwd, ["switch", "-q", "topic"]);
  expectInstalls(cwd, before, [
    { command: "bun -e 0 -- pnpm", cwd: ".", exitCode: 0 },
  ]);
});

it("installs the merged lockfile before a validation command reads it", () => {
  const cwd = fixture();
  const before = baseChange(cwd, "bun.lock", "new");
  git(cwd, ["merge", "-q", "--no-ff", "base"]);
  expect(refresh(cwd, ["--before", before])).toEqual({
    outcome: "installed",
    installs: [{ command: installCommand, cwd: ".", exitCode: 0 }],
  });
  const validation = Bun.spawnSync(
    [
      process.execPath,
      "-e",
      `if (await Bun.file("installed-version").text() !== "new") process.exit(1)`,
    ],
    {
      cwd,
      env,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expectSpawnExit(validation, 0);
});

it("finds a manifest-only change in the resolved merge index", () => {
  const cwd = fixture();
  baseChange(cwd, "package.json", '{"dependencies":{}}');
  git(cwd, ["merge", "-q", "--no-commit", "--no-ff", "base"]);
  expect(refresh(cwd, []).outcome).toBe("installed");
  expect(existsSync(join(cwd, "installed-version"))).toBe(true);
  git(cwd, ["rev-parse", "--verify", "MERGE_HEAD"]);
});

it("finds a lockfile merged without conflict when another file conflicted", () => {
  const cwd = fixture();
  baseChange(cwd, "bun.lock", "new");
  git(cwd, ["switch", "-q", "base"]);
  writeFileSync(join(cwd, "example.txt"), "base");
  git(cwd, ["commit", "-qam", "base conflict side"]);
  git(cwd, ["switch", "-q", "topic"]);
  writeFileSync(join(cwd, "example.txt"), "topic");
  git(cwd, ["commit", "-qam", "topic conflict side"]);
  git(cwd, ["merge", "--no-edit", "base"], 1);
  expect(refresh(cwd, [], 2).reason).toContain("still has conflicts");
  git(cwd, ["add", "example.txt"]);
  expect(refresh(cwd, []).outcome).toBe("installed");
  expect(existsSync(join(cwd, "installed-version"))).toBe(true);
});

it("skips a clean merge whose dependency inputs did not change", () => {
  const cwd = fixture();
  const before = baseChange(cwd, "example.txt", "updated");
  git(cwd, ["merge", "-q", "--no-ff", "base"]);
  expect(refresh(cwd, ["--before", before])).toEqual({
    outcome: "skipped",
    installs: [],
  });
  expect(existsSync(join(cwd, "installed-version"))).toBe(false);
});

it("labels a failed install and keeps its command and exit code", () => {
  const cwd = fixture();
  const before = baseChange(cwd, "bun.lock", "new");
  git(cwd, ["merge", "-q", "--no-ff", "base"]);
  writeFileSync(join(cwd, "install-fixture.ts"), "process.exit(17);");
  const report = refresh(cwd, ["--before", before], 1);
  expect(report.outcome).toBe("failed");
  expect(report.installs).toEqual([
    { command: installCommand, cwd: ".", exitCode: 17 },
  ]);
  expect(report.reason).toContain("install failed");
});

it("uses the driver's worktree and reviewed install override", () => {
  const cwd = fixture();
  const before = baseChange(cwd, "bun.lock", "new");
  git(cwd, ["merge", "-q", "--no-ff", "base"]);
  writeFileSync(
    join(cwd, ".config/jig.yaml"),
    "drive:\n  dependency_install:\n    bun.lock: false\n",
  );
  const report = refresh(fixture(), ["--before", "HEAD^1"], 0, {
    DRIVE_PR_TARGET: "99",
    DRIVE_PR_WORKTREE: cwd,
    DRIVE_PR_POLICY_BASE: before,
  });
  expect(report.outcome).toBe("installed");
  expect(report.installs).toEqual([
    { command: installCommand, cwd: ".", exitCode: 0 },
  ]);
});

it("refuses an installer that stages a lockfile rewrite", () => {
  const cwd = fixture();
  const before = baseChange(cwd, "bun.lock", "new");
  git(cwd, ["merge", "-q", "--no-ff", "base"]);
  writeFileSync(
    join(cwd, "install-fixture.ts"),
    `await Bun.write("bun.lock", "rewritten");
const result = Bun.spawnSync(["git", "add", "bun.lock"]);
process.exit(result.exitCode ?? 1);`,
  );
  const report = refresh(cwd, ["--before", before], 1);
  expect(report.reason).toContain("failed to preserve the merge tree");
  expect(report.reason).toContain("bun.lock");
});

it("refuses an installer that rewrites a tracked source file", () => {
  const cwd = fixture();
  const before = baseChange(cwd, "bun.lock", "new");
  git(cwd, ["merge", "-q", "--no-ff", "base"]);
  writeFileSync(
    join(cwd, "install-fixture.ts"),
    `await Bun.write("example.txt", "rewritten");`,
  );
  const report = refresh(cwd, ["--before", before], 1);
  expect(report.reason).toContain("failed to preserve the merge tree");
  expect(report.reason).toContain("working tree");
});

for (const flag of ["--assume-unchanged", "--skip-worktree"])
  it(`refuses an installer that overwrites a ${flag} source edit`, () => {
    const cwd = fixture();
    const before = baseChange(cwd, "bun.lock", "new");
    git(cwd, ["merge", "-q", "--no-ff", "base"]);
    writeFileSync(join(cwd, "example.txt"), "existing edit");
    git(cwd, ["update-index", flag, "example.txt"]);
    writeFileSync(
      join(cwd, "install-fixture.ts"),
      `await Bun.write("example.txt", "overwritten");`,
    );
    const report = refresh(cwd, ["--before", before], 1);
    expect(report.reason).toContain("failed to preserve the merge tree");
    expect(report.reason).toContain("working tree");
  });

for (const flag of ["--assume-unchanged", "--skip-worktree"])
  it.skipIf(
    skipsOnWindows(
      "file-system",
      "chmod does not preserve POSIX executable-mode semantics on Windows",
    ),
  )(
    `refuses an installer that changes executable permissions on a ${flag} source file`,
    () => {
      const cwd = fixture();
      const before = baseChange(cwd, "bun.lock", "new");
      git(cwd, ["merge", "-q", "--no-ff", "base"]);
      git(cwd, ["update-index", flag, "example.txt"]);
      writeFileSync(
        join(cwd, "install-fixture.ts"),
        `import { chmodSync } from "node:fs";
chmodSync("example.txt", 0o755);`,
      );
      const report = refresh(cwd, ["--before", before], 1);
      expect(report.reason).toContain("failed to preserve the merge tree");
      expect(report.reason).toContain("working tree");
    },
  );

for (const flag of ["--assume-unchanged", "--skip-worktree"])
  it(`refuses an installer that replaces a ${flag} source file with a symlink`, () => {
    const cwd = fixture();
    const before = baseChange(cwd, "bun.lock", "new");
    git(cwd, ["merge", "-q", "--no-ff", "base"]);
    git(cwd, ["update-index", flag, "example.txt"]);
    writeFileSync(join(cwd, "same-content"), "initial");
    writeFileSync(
      join(cwd, "install-fixture.ts"),
      `import { rmSync, symlinkSync } from "node:fs";
rmSync("example.txt");
symlinkSync("same-content", "example.txt");`,
    );
    const report = refresh(cwd, ["--before", before], 1);
    expect(report.reason).toContain("failed to preserve the merge tree");
    expect(report.reason).toContain("working tree");
  });

it.skipIf(skipsOnWindows("file-system", "a FIFO is a POSIX file type"))(
  "refuses an installer that replaces a tracked file with a FIFO",
  () => {
    const cwd = fixture();
    const before = baseChange(cwd, "bun.lock", "new");
    git(cwd, ["merge", "-q", "--no-ff", "base"]);
    writeFileSync(
      join(cwd, "install-fixture.ts"),
      `import { rmSync } from "node:fs";
rmSync("example.txt");
const result = Bun.spawnSync(["mkfifo", "example.txt"]);
process.exit(result.exitCode ?? 1);`,
    );
    const report = refresh(cwd, ["--before", before], 2);
    expect(report.outcome).toBe("error");
    expect(report.reason).toContain("not a regular file or symbolic link");
  },
);

it.skipIf(
  skipsOnWindows(
    "file-system",
    "chmod cannot make a file owner-unreadable on Windows",
  ) || process.getuid?.() === 0,
)("refuses certification when a tracked file cannot be inspected", () => {
  const cwd = fixture();
  const before = baseChange(cwd, "bun.lock", "new");
  git(cwd, ["merge", "-q", "--no-ff", "base"]);
  writeFileSync(
    join(cwd, "install-fixture.ts"),
    `import { chmodSync } from "node:fs";
chmodSync("example.txt", 0o000);`,
  );
  const report = refresh(cwd, ["--before", before], 2);
  expect(report.outcome).toBe("error");
  expect(report.reason).toContain("cannot inspect tracked path example.txt");
});
