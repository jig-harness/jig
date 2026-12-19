// The prepared checkout a work order names, checked against a real git
// repository: a clean worktree of loose and of packed objects is accepted,
// and a missing object, a non-commit name, a staged change, a changed or
// missing file and an untracked file are refused.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { requireUnshimmedGit } from "../../../lib/test-helpers/unshimmed-git.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { checkoutProblem } from "../../../packages/harness/src/checkout.ts";
import type { Order } from "../../../packages/harness/src/protocol.ts";
import type { Snapshot } from "../../../packages/harness/src/snapshot.ts";

const GIT = requireUnshimmedGit();
const FORGES = ["forge.example"];
const BRANCH = "jig/feat-7";
const REPO = "acme/app";

const git = (cwd: string, args: readonly string[]): string => {
  const ran = Bun.spawnSync([GIT, ...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  expectSpawnExit(
    { exitCode: ran.exitCode, stdout: ran.stdout, stderr: ran.stderr },
    0,
    `git ${args[0] ?? ""}`,
  );
  return ran.stdout.toString().trim();
};

let scratch: string;
let repository: string;
let base: string;
let head: string;

beforeAll(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-checkout-")));
  repository = join(scratch, "work");
  git(scratch, ["init", "-q", repository]);
  git(repository, ["config", "user.email", "jig@example"]);
  git(repository, ["config", "user.name", "Jig"]);
  git(repository, ["checkout", "-q", "-b", BRANCH]);
  writeFileSync(join(repository, "a.txt"), "one\n");
  writeFileSync(join(repository, "run.sh"), "#!/bin/sh\n");
  chmodSync(join(repository, "run.sh"), 0o755);
  git(repository, ["add", "a.txt", "run.sh"]);
  git(repository, ["commit", "-q", "-m", "base"]);
  base = git(repository, ["rev-parse", "HEAD"]);
  writeFileSync(join(repository, "b.txt"), "two\n");
  git(repository, ["add", "b.txt"]);
  git(repository, ["commit", "-q", "-m", "head"]);
  head = git(repository, ["rev-parse", "HEAD"]);
  git(repository, [
    "remote",
    "add",
    "origin",
    `https://${FORGES[0]}/${REPO}.git`,
  ]);
});

afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const order = (edit: Record<string, unknown> = {}): Order =>
  ({
    kind: "conflict.resolve",
    v: 1,
    id: "order-1",
    payload: {
      workId: "w7",
      attempt: 3,
      authorityGeneration: 7,
      repo: REPO,
      branch: BRANCH,
      headSha: head,
      baseSha: base,
      snapshot: {},
      execution: {},
      ...edit,
    },
  }) as unknown as Order;

const snapshot = (): Snapshot =>
  ({ pr: { baseSha: base, headSha: head } }) as unknown as Snapshot;

const check = (): string | undefined =>
  checkoutProblem(repository, order(), snapshot(), FORGES)?.reason;

describe.skipIf(
  skipsOnWindows("file-system", "the rules read POSIX modes and links"),
)("the prepared checkout", () => {
  test("a clean worktree of loose objects is accepted", () => {
    expect(check()).toBeUndefined();
  });

  test("a clean worktree of packed objects is accepted", () => {
    git(repository, ["gc", "-q"]);
    expect(check()).toBeUndefined();
  });

  test("a commit the repository does not hold is refused", () => {
    const reason = checkoutProblem(
      repository,
      order({ headSha: "c".repeat(40) }),
      snapshot(),
      FORGES,
    )?.reason;
    expect(reason).toContain("the workspace is at");
    expect(reason).toContain("not the order's");
  });

  test("a reflected object that is not a commit is refused", () => {
    const blob = git(repository, ["rev-parse", `${head}:a.txt`]);
    const headFile = join(repository, ".git", "HEAD");
    const saved = git(repository, ["symbolic-ref", "HEAD"]);
    writeFileSync(headFile, `${blob}\n`);
    try {
      const reason = checkoutProblem(
        repository,
        order({ headSha: blob }),
        snapshot(),
        FORGES,
      )?.reason;
      expect(reason).toContain(`has a blob at the checked-out commit ${blob}`);
    } finally {
      git(repository, ["symbolic-ref", "HEAD", saved]);
    }
  });

  test("a staged change is refused", () => {
    writeFileSync(join(repository, "a.txt"), "changed\n");
    git(repository, ["add", "a.txt"]);
    try {
      expect(check()).toContain("staged");
    } finally {
      git(repository, ["reset", "-q", "--hard", "HEAD"]);
    }
  });

  test("a changed file is refused", () => {
    writeFileSync(join(repository, "a.txt"), "changed\n");
    try {
      expect(check()).toContain("a.txt changed");
    } finally {
      git(repository, ["reset", "-q", "--hard", "HEAD"]);
    }
  });

  test("a changed mode is refused", () => {
    chmodSync(join(repository, "run.sh"), 0o644);
    try {
      expect(check()).toContain("run.sh changed");
    } finally {
      git(repository, ["reset", "-q", "--hard", "HEAD"]);
    }
  });

  test("a missing file is refused", () => {
    unlinkSync(join(repository, "a.txt"));
    try {
      expect(check()).toContain("is missing a.txt");
    } finally {
      git(repository, ["reset", "-q", "--hard", "HEAD"]);
    }
  });

  test("an untracked file is refused", () => {
    writeFileSync(join(repository, "earlier.txt"), "earlier work\n");
    try {
      expect(check()).toContain("untracked file earlier.txt");
    } finally {
      unlinkSync(join(repository, "earlier.txt"));
    }
  });
});
