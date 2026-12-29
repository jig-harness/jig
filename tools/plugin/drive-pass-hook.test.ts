import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  chmodSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../plugin/shared/guarded-git-spawn.ts";
import { load } from "../../plugin/shared/vendor/js-yaml.mjs";
import { protectedPaths } from "../../packages/hub/src/work/merge-controls.ts";
import { writeWorkingArtifact } from "./artifact.ts";

/** The harness run from its sources: none is installed here. */
const SKILL_PROGRAM = resolve(
  import.meta.dirname,
  "../packages/harness/skill-program.ts",
);

let scratch: string;
let cache: string;

beforeAll(() => {
  scratch = mkdtempSync(join(tmpdir(), "jig-drive-pass-hook-"));
  const artifact = join(scratch, "artifact");
  writeWorkingArtifact(resolve(import.meta.dirname, "../.."), artifact);
  cache = join(artifact, "plugin");
  const shared = "packages/harness/src/shared";
  cpSync(
    resolve(import.meta.dirname, "../..", shared),
    join(artifact, shared),
    {
      recursive: true,
    },
  );
  cpSync(
    join(resolve(import.meta.dirname, "../.."), "lib/retry"),
    join(artifact, "lib/retry"),
    { recursive: true },
  );
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** The arguments the copy's registration gives to Bun. */
function copiedPreToolHook(): string[] {
  const registration = JSON.parse(
    readFileSync(join(cache, "hooks", "hooks.json"), "utf8"),
  ) as { hooks: { PreToolUse: { hooks: { command: string }[] }[] } };
  const command = registration.hooks.PreToolUse[0]?.hooks[0]?.command ?? "";
  const files = [...command.matchAll(/\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)"/g)];
  expect(files).not.toEqual([]);
  return files.map((match) => join(cache, match[1] ?? "missing"));
}

test.each([false, true])(
  "the copied drive pass hook refuses a direct push (push hold: %s)",
  (hold) => {
    const passEnv = {
      ...process.env,
      HOME: scratch,
      USERPROFILE: scratch,
      DRIVE_PR_MAILBOX_DIR: mkdtempSync(join(scratch, "pass-mailbox-")),
      DRIVE_PR_TARGET: "42",
      JIG_DRIVE_PASS_GUARD: "1",
      JIG_TURN_BUDGET: "0",
    };
    if (hold) {
      const directive = spawnSync(
        process.execPath,
        [
          SKILL_PROGRAM,
          "skill",
          "drive-pr",
          "mailbox",
          "send",
          "42",
          "--kind",
          "directive",
          "--from",
          "operator",
          "--command",
          "hold-push",
        ],
        { cwd: scratch, env: passEnv, encoding: "utf8", timeout: 10_000 },
      );
      expectSpawnExit({ ...directive, exitCode: directive.status }, 0);
    }
    const result = spawnSync(process.execPath, copiedPreToolHook(), {
      cwd: scratch,
      env: passEnv,
      encoding: "utf8",
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "git push" },
      }),
      timeout: 10_000,
    });
    expectSpawnExit({ ...result, exitCode: result.status }, 2);
    expect(result.stderr).toContain("refusing direct git push");
  },
);

test.skipIf(
  skipsOnWindows(
    "powershell",
    "process-boundary PATH shims use POSIX shell wrappers",
  ),
)(
  "the copied harness sources run process-boundary PATH shims outside the repository",
  () => {
    const shimModule = join(
      scratch,
      "artifact/packages/harness/src/shared/drive-pass-shim.ts",
    );
    const repo = mkdtempSync(join(scratch, "copied-shim-repo-"));
    const fakeBin = join(repo, "bin");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, "gh"), "#!/bin/sh\necho reached-gh\n", "utf8");
    chmodSync(join(fakeBin, "gh"), 0o755);

    const probe = `
import { installPassGuardShims } from ${JSON.stringify(shimModule)};
const installed = installPassGuardShims(process.env, ${JSON.stringify(repo)});
try {
  const push = Bun.spawnSync(["sh", "-c", "git push origin main"], { cwd: ${JSON.stringify(repo)}, env: installed.env, stderr: "pipe" });
  const merge = Bun.spawnSync(["sh", "-c", "gh pr merge 42"], { cwd: ${JSON.stringify(repo)}, env: installed.env, stderr: "pipe" });
  console.log(JSON.stringify({
    pushCode: push.exitCode,
    pushErr: push.stderr.toString(),
    mergeCode: merge.exitCode,
    mergeErr: merge.stderr.toString(),
  }));
} finally {
  installed.cleanup();
}
`;
    const res = spawnSync(process.execPath, ["-e", probe], {
      cwd: repo,
      env: {
        ...withoutLeakyGitEnv(process.env),
        PATH: `${fakeBin}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        JIG_DRIVE_PASS_GUARD: "1",
      },
      encoding: "utf8",
      timeout: 15_000,
    });
    expectSpawnExit({ ...res, exitCode: res.status }, 0, "copied shim probe");
    const out = JSON.parse(res.stdout) as {
      pushCode: number;
      pushErr: string;
      mergeCode: number;
      mergeErr: string;
    };
    expect(out.pushCode).toBe(2);
    expect(out.pushErr).toContain("refusing direct git push");
    expect(out.mergeCode).toBe(2);
    expect(out.mergeErr).toContain("refusing direct forge merge");
  },
);

test("a merge that touches the drive-pass rule or its start needs a person", () => {
  const repo = join(import.meta.dir, "..", "..");
  const config = load(
    readFileSync(join(repo, ".config", "jig.yaml"), "utf8"),
  ) as { pull_requests: { merge: { protected_paths: string[] } } };
  const rule = readdirSync(join(repo, "plugin", "shared"))
    .filter((name) => /^drive-pass-.*\.ts$/.test(name))
    .map((name) => `plugin/shared/${name}`);
  expect(rule).toContain("plugin/shared/drive-pass-guard.ts");
  const paths = [
    "plugin/hooks/hooks.json",
    "plugin/hooks/turn-budget-guard.ts",
    "plugin/runtime/drive-pass-start.ts",
    ...rule,
  ];
  const found = protectedPaths({
    paths,
    regularPaths: paths,
    checkRequired: false,
    protectedGlobs: config.pull_requests.merge.protected_paths,
  });
  expect(found?.paths).toEqual(paths.toSorted());
});
