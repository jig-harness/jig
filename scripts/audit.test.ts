import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../lib/test-helpers/expect-spawn-exit.ts";
import packageJson from "../package.json" with { type: "json" };
import { renameLimitEnv } from "./audit.ts";

test("audit lifts git's rename limit after the config the caller already set", () => {
  expect(renameLimitEnv({})).toEqual({
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "diff.renameLimit",
    GIT_CONFIG_VALUE_0: "100000",
  });
  expect(renameLimitEnv({ GIT_CONFIG_COUNT: "2" })).toEqual({
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_2: "diff.renameLimit",
    GIT_CONFIG_VALUE_2: "100000",
  });
  expect(renameLimitEnv({ GIT_CONFIG_COUNT: "x" }).GIT_CONFIG_COUNT).toBe("1");
});

test("audit checks the pushed branch against the remote default branch", () => {
  const scratch = mkdtempSync(join(tmpdir(), "jig-audit-"));
  const cwd = join(scratch, "checkout");
  const untrustedBin = join(scratch, "untrusted-bin");
  mkdirSync(cwd);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd });
    expectSpawnExit(result, 0, args.join(" "));
    return result.stdout.toString().trim();
  };
  const audit = (upstreamBase?: string, dir = cwd) =>
    Bun.spawnSync([process.execPath, "run", "audit"], {
      cwd: dir,
      env: {
        ...Bun.env,
        FALLOW_AUDIT_BASE: upstreamBase,
        PATH:
          untrustedBin +
          delimiter +
          join(import.meta.dir, "../node_modules/.bin") +
          delimiter +
          (Bun.env.PATH ?? ""),
      },
    });
  try {
    git("init", "--initial-branch=main");
    git("config", "user.name", "Audit Test");
    git("config", "user.email", "audit@example.invalid");
    git("init", "--bare", join(scratch, "remote"));
    git("remote", "add", "origin", join(scratch, "remote"));
    mkdirSync(untrustedBin);
    const hijackedGit = join(untrustedBin, "git");
    writeFileSync(
      hijackedGit,
      `#!/bin/sh\ntouch ${join(scratch, "hijacked-git")}\n`,
    );
    chmodSync(hijackedGit, 0o755);
    writeFileSync(join(cwd, ".gitignore"), "node_modules/\n");
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        scripts: {
          audit: packageJson.scripts.audit.replace(
            "scripts/audit.ts",
            JSON.stringify(join(import.meta.dir, "audit.ts")),
          ),
        },
      }),
    );
    writeFileSync(
      join(cwd, ".fallowrc.json"),
      JSON.stringify({ entry: ["index.ts"] }),
    );
    writeFileSync(join(cwd, "index.ts"), "console.log('base');\n");
    git("add", ".");
    git("commit", "-m", "Base");
    git("push", "-u", "origin", "main");
    const base = git("rev-parse", "HEAD");

    git("switch", "-c", "topic");
    const branches = Array.from(
      { length: 30 },
      (_, i) => `if (value === ${i}) return "${i}";`,
    );
    writeFileSync(
      join(cwd, "index.ts"),
      `function auditFinding(value: number) {\n${branches.join("\n")}\nreturn "";\n}\nconsole.log(auditFinding(0));\n`,
    );
    git("commit", "-am", "Introduce complexity");
    git("push", "-u", "origin", "topic");
    const topic = git("rev-parse", "@{upstream}");

    const result = audit();
    expectSpawnExit(result, 1);
    expect(existsSync(join(scratch, "hijacked-git"))).toBeFalse();
    expect(result.stdout.toString() + result.stderr.toString()).toContain(
      "auditFinding",
    );
    expect(result.stdout.toString() + result.stderr.toString()).toContain(base);

    git("update-ref", "-d", "refs/remotes/origin/main");
    const missing = audit(topic);
    expectSpawnExit(missing, 2);
    expect(missing.stderr.toString()).toContain("origin/main");

    git("update-ref", "refs/remotes/origin/default", base);
    git(
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/default",
    );
    const symbolic = audit(topic);
    expectSpawnExit(symbolic, 1);
    expect(symbolic.stdout.toString()).toContain(base);

    git("switch", "-c", "clean", base);
    writeFileSync(join(cwd, "index.ts"), "console.log('clean');\n");
    git("commit", "-am", "Clean change");
    expectSpawnExit(audit(), 0);

    const shallowDir = join(scratch, "shallow");
    const clone = Bun.spawnSync([
      "git",
      "clone",
      "--depth",
      "1",
      `file://${join(scratch, "remote")}`,
      shallowDir,
      "--branch",
      "topic",
    ]);
    expectSpawnExit(clone, 0, "shallow clone");
    const shallow = audit(undefined, shallowDir);
    expectSpawnExit(shallow, 2);
    expect(shallow.stderr.toString()).toContain("shallow");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("audit compares a pull_request event against its base branch instead of origin/main", () => {
  const scratch = mkdtempSync(join(tmpdir(), "jig-audit-pr-"));
  const cwd = join(scratch, "checkout");
  mkdirSync(cwd);
  const git = (...args: string[]) => {
    const result = Bun.spawnSync(["git", ...args], { cwd });
    expectSpawnExit(result, 0, args.join(" "));
    return result.stdout.toString().trim();
  };
  try {
    git("init", "--initial-branch=main");
    git("config", "user.name", "Audit Test");
    git("config", "user.email", "audit@example.invalid");
    git("init", "--bare", join(scratch, "remote"));
    git("remote", "add", "origin", join(scratch, "remote"));
    writeFileSync(join(cwd, ".gitignore"), "node_modules/\n");
    writeFileSync(
      join(cwd, "package.json"),
      JSON.stringify({
        scripts: {
          audit: packageJson.scripts.audit.replace(
            "scripts/audit.ts",
            JSON.stringify(join(import.meta.dir, "audit.ts")),
          ),
        },
      }),
    );
    writeFileSync(
      join(cwd, ".fallowrc.json"),
      JSON.stringify({ entry: ["index.ts", "other.ts"] }),
    );
    writeFileSync(join(cwd, "index.ts"), "console.log('main');\n");
    writeFileSync(join(cwd, "other.ts"), "console.log('other');\n");
    git("add", ".");
    git("commit", "-m", "Main base");
    git("push", "-u", "origin", "main");

    // Program branch diverges from main with a pre-existing complex function.
    git("switch", "-c", "program-base");
    const branches = Array.from(
      { length: 30 },
      (_, i) => `if (value === ${i}) return "${i}";`,
    );
    writeFileSync(
      join(cwd, "index.ts"),
      `function preexisting(value: number) {\n${branches.join("\n")}\nreturn "";\n}\nconsole.log(preexisting(0));\n`,
    );
    git("commit", "-am", "Program base work");
    git("push", "-u", "origin", "program-base");
    const programBase = git("rev-parse", "HEAD");

    // PR targets program-base and only makes a clean edit to other.ts.
    git("switch", "-c", "pr-topic");
    writeFileSync(join(cwd, "other.ts"), "console.log('updated');\n");
    git("commit", "-am", "Clean PR edit");

    const topic = git("rev-parse", "HEAD");
    git("switch", "program-base");
    writeFileSync(join(cwd, "third.ts"), "console.log('later base');\n");
    git("add", "third.ts");
    git("commit", "-m", "Advance the program base");
    const mergeParent = git("rev-parse", "HEAD");
    git(
      "-c",
      "rerere.enabled=false",
      "merge",
      "--no-ff",
      "pr-topic",
      "-m",
      "Synthesize the PR merge",
    );
    // On a rerun the remote ref can already contain the synthetic merge.
    git("update-ref", "refs/remotes/origin/program-base", "HEAD");

    const eventPath = join(scratch, "event.json");
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: { base: { sha: programBase }, head: { sha: topic } },
      }),
    );
    const runForEvent = (path: string) =>
      Bun.spawnSync([process.execPath, "run", "audit"], {
        cwd,
        env: {
          ...Bun.env,
          GITHUB_EVENT_NAME: "pull_request",
          GITHUB_EVENT_PATH: path,
          GITHUB_WORKSPACE: cwd,
        },
      });
    const clean = runForEvent(eventPath);
    expectSpawnExit(clean, 0, "PR targeting program-base");
    expect(clean.stdout.toString()).toContain(`audit: base ${mergeParent} `);

    writeFileSync(
      join(cwd, "other.ts"),
      `function auditFinding(value: number) {\n${branches.join("\n")}\nreturn "";\n}\nconsole.log(auditFinding(0));\n`,
    );
    const finding = runForEvent(eventPath);
    expectSpawnExit(finding, 1, "PR audit still checks local changes");
    expect(finding.stderr.toString() + finding.stdout.toString()).toContain(
      "auditFinding",
    );
    expectSpawnExit(
      runForEvent(join(scratch, "missing-event.json")),
      2,
      "unreadable PR event",
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
