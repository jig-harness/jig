import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { requireUnshimmedGit } from "../../../../lib/test-helpers/unshimmed-git.ts";
import { shellQuote } from "../../../../plugin/shared/cli.ts";
import {
  cleanupFixtures,
  fixture,
  git,
  launch,
  review,
  roots,
  sessions,
  type SetupState,
} from "./review-fixture.ts";

afterEach(cleanupFixtures);

function standIn(add: string) {
  const bin = mkdtempSync(join(tmpdir(), "review git "));
  roots.push(bin);
  const calls = join(bin, "adds");
  writeFakeProgram(
    join(bin, "git"),
    `#!/usr/bin/env bun
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
const realGit = ${JSON.stringify(requireUnshimmedGit())};
const args = process.argv.slice(2);
const call = () => Bun.spawnSync([realGit, ...args], { stdout: "inherit", stderr: "inherit" }).exitCode;
if (args[0] === "worktree" && args[1] === "add") {
  const target = args[3];
  const clone = Bun.spawnSync([realGit, "rev-parse", "--path-format=absolute", "--git-common-dir"]).stdout.toString().trimEnd();
  const registration = join(clone, "worktrees", basename(target));
  const calls = ${JSON.stringify(calls)};
  appendFileSync(calls, JSON.stringify(target) + "\\n");
  const count = readFileSync(calls, "utf8").trimEnd().split("\\n").length;
  function missingLock(lock = join(registration, "locked"), trailer = "") {
    console.error("Preparing a detached checkout\\nlock operation: " + lock + ": missing" + trailer);
    process.exit(128);
  }
  ${add}
}
process.exit(call());
`,
  );
  return {
    bin,
    env: { ...process.env, PATH: [bin, process.env.PATH].join(delimiter) },
    adds: (): string[] =>
      readFileSync(calls, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line)),
  };
}

function outcome(result: {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}) {
  expectSpawnExit(result, 0);
  const state: SetupState = JSON.parse(result.stdout);
  sessions.push(state.session);
  return state;
}

const loseRegistration = `
mkdirSync(registration, { recursive: true });
rmSync(registration, { recursive: true });
`;

test.each([1, 2, Infinity])(
  "review setup with %s missing registrations",
  (failures) => {
    const root = fixture();
    const fake = standIn(`
if (count <= ${failures}) {
  ${loseRegistration}
  missingLock();
}`);
    const result = review(
      root,
      ["setup", "--base", "main", "--files", "kept.ts"],
      fake.env,
    );
    if (failures === Infinity) {
      expectSpawnExit(result, 1);
      expect(result.stderr).toContain(
        "Preparing a detached checkout\nlock operation:",
      );
      expect(result.stderr).toContain(": missing\n");
      expect(existsSync(fake.adds()[0] as string)).toBe(false);
    } else {
      const state = outcome(result);
      expect(readFileSync(join(state.baseTree, "kept.ts"), "utf8")).toBe(
        "base\n",
      );
    }
    expect(fake.adds()).toHaveLength(Math.min(3, failures + 1));
    expect(new Set(fake.adds()).size).toBe(1);
  },
);

test.each([
  [
    "a live registration",
    "mkdirSync(registration, { recursive: true }); missingLock();",
  ],
  [
    "a different registration",
    'missingLock(join(clone, "worktrees", "other", "locked"));',
  ],
  ["a later diagnostic", 'missingLock(undefined, "\\ncheckout failed");'],
  [
    "a checkout already written",
    'mkdirSync(target); writeFileSync(join(target, ".git"), "gitdir: absent\\n"); missingLock();',
  ],
])("review setup preserves the error for %s", (_reason, inject) => {
  const root = fixture();
  const fake = standIn(inject);
  const result = review(root, ["setup", "--base", "main"], fake.env);
  expectSpawnExit(result, 1);
  expect(result.stderr).toContain(
    "Preparing a detached checkout\nlock operation:",
  );
  expect(fake.adds()).toHaveLength(1);
});

test.skipIf(process.platform === "win32")(
  "review setup retries with a symlinked .git directory",
  () => {
    const root = fixture();
    const fake = standIn(`
if (count === 1) {
  ${loseRegistration}
  missingLock(join(process.cwd(), ".git", "worktrees", basename(target), "locked"));
}`);
    const directory = join(fake.bin, "actual git directory");
    renameSync(join(root, ".git"), directory);
    symlinkSync(directory, join(root, ".git"), "dir");
    outcome(review(root, ["setup", "--base", "main"], fake.env));
    expect(fake.adds()).toHaveLength(2);
  },
);

test.skipIf(process.platform === "win32")(
  "two reviews retain their own commits when the delayed registration is removed",
  async () => {
    const root = fixture();
    git(root, "commit", "--allow-empty", "-m", "second base");
    const slowHead = git(root, "rev-parse", "main");
    const fastHead = git(root, "rev-parse", "change");
    const marker = join(root, "registration");
    const resume = join(root, "continue-add");
    const fake = standIn(`
if (args[4] === "origin/main" && count === 1) {
  mkdirSync(registration, { recursive: true });
  writeFileSync(${JSON.stringify(marker)}, registration);
  const deadline = performance.now() + 10_000;
  while (!existsSync(${JSON.stringify(resume)})) {
    if (performance.now() >= deadline) process.exit(2);
    // fixed-delay: pause between polls for the other review to finish
    await Bun.sleep(10);
  }
  if (!existsSync(registration)) missingLock();
  // Git has already chosen this ID. If the other review recreated it,
  // model writing the delayed checkout's metadata to that same registration.
  const exit = call();
  if (exit !== 0) process.exit(exit);
  const pointer = join(target, ".git");
  const temporary = readFileSync(pointer, "utf8").trimEnd().slice("gitdir: ".length);
  rmSync(registration, { recursive: true });
  renameSync(temporary, registration);
  writeFileSync(pointer, "gitdir: " + registration + "\\n");
  process.exit(0);
}
`);
    const slow = Bun.spawn(
      [
        process.execPath,
        ...launch,
        "setup",
        "--base",
        "main",
        "--files",
        "kept.ts",
      ],
      {
        cwd: root,
        env: fake.env,
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    const slowResult = Promise.all([
      slow.exited,
      slow.stdout.text(),
      slow.stderr.text(),
    ]).then(([exitCode, stdout, stderr]) => ({ exitCode, stdout, stderr }));
    try {
      const deadline = performance.now() + 5000;
      while (!existsSync(marker)) {
        if (performance.now() >= deadline)
          throw new Error("the first add did not reserve a registration");
        // fixed-delay: pause between polls for the first add to reserve its registration
        await Bun.sleep(10);
      }
      rmSync(readFileSync(marker, "utf8"), { recursive: true });
      const fast = outcome(
        review(
          root,
          ["setup", "--base", "change", "--files", "kept.ts"],
          fake.env,
        ),
      );
      writeFileSync(resume, "");
      const delayed = outcome(await slowResult);
      expect(git(fast.baseTree, "rev-parse", "HEAD")).toBe(fastHead);
      expect(git(delayed.baseTree, "rev-parse", "HEAD")).toBe(slowHead);
      expect(fake.adds()).toHaveLength(3);
    } finally {
      writeFileSync(resume, "");
      await slowResult;
    }
  },
);

test.skipIf(process.platform === "win32")(
  "a checkout hook's nested add failure reaches review intact",
  () => {
    const root = fixture();
    const fake = standIn(`
if (basename(target) === "nested") {
  ${loseRegistration}
  const lock = join(registration, "locked");
  console.error("Preparing a detached checkout\\nfatal: could not open '" + lock + "' for writing: No such file or directory");
  process.exit(128);
}
`);
    const nested = join(fake.bin, "nested");
    writeFakeProgram(
      join(root, ".git", "hooks", "post-checkout"),
      `#!/bin/sh
cd ${shellQuote(root)}
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
exec ${shellQuote(join(fake.bin, "git"))} worktree add --detach ${shellQuote(nested)} main
`,
    );
    const result = review(root, ["setup", "--base", "main"], fake.env);
    expectSpawnExit(result, 1);
    expect(result.stderr).toContain(
      `Preparing a detached checkout\nfatal: could not open '${join(root, ".git", "worktrees", "nested", "locked")}' for writing: No such file or directory\n`,
    );
    expect(fake.adds()).toEqual([expect.any(String), nested]);
  },
);

test.skipIf(process.platform === "win32")(
  "review leaves the checkout hook's environment intact",
  () => {
    const root = fixture();
    const bin = mkdtempSync(join(tmpdir(), "review environment "));
    roots.push(bin);
    const seen = join(bin, "hook-env");
    writeFakeProgram(
      join(root, ".git", "hooks", "post-checkout"),
      `#!/bin/sh
printf '%s\\n' "\${LC_ALL-unset}" "\${REVIEW_UNLISTED-unset}" "$HOME" "$PATH" "$SSL_CERT_FILE" > ${shellQuote(seen)}
`,
    );
    const home = join(bin, "private home");
    mkdirSync(home);
    const path = [bin, process.env.PATH].join(delimiter);
    outcome(
      review(root, ["setup", "--base", "main"], {
        ...process.env,
        HOME: home,
        PATH: path,
        LC_ALL: "C",
        REVIEW_UNLISTED: "kept out",
        SSL_CERT_FILE: join(bin, "certs"),
      }),
    );
    expect(readFileSync(seen, "utf8").trimEnd().split("\n")).toEqual([
      "unset",
      "unset",
      home,
      [git(root, "--exec-path"), path].join(delimiter),
      join(bin, "certs"),
    ]);
  },
);
