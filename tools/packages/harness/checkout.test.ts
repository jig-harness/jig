// The prepared checkout a work order names, checked against a real git
// repository: a clean worktree of loose and of packed objects is accepted,
// and a missing object, a non-commit name, a staged change, a changed or
// missing file and an untracked file are refused.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { deflateSync } from "node:zlib";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import { writeGitView } from "../../../packages/harness/src/git-view.ts";
import { verifyCheckout } from "../../../packages/harness/src/checkout.ts";
import { GitObjects } from "../../../packages/harness/src/git-objects.ts";
import {
  type Installed,
  programDigest,
} from "../../../packages/harness/src/installed.ts";
import { pluginTreeDigest } from "../../../packages/harness/src/plugin-tree.ts";
import type { Prepared } from "../../../packages/harness/src/prepare.ts";
import type { Order } from "../../../packages/harness/src/protocol.ts";
import { refuse } from "../../../packages/harness/src/refusal.ts";
import type { Snapshot } from "../../../packages/harness/src/snapshot.ts";
import { verifyLaunch } from "../../../packages/harness/src/verify.ts";
import { git } from "./git-fixture.ts";

const FORGES = ["forge.example"];
const RULES = { forges: FORGES, dependencyDirs: [] };
const BRANCH = "jig/feat-7";
const REPO = "acme/app";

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

/** Why the checkout is refused, or `undefined` when it is verified. */
async function checkoutProblem(...asked: Parameters<typeof verifyCheckout>) {
  const checked = await verifyCheckout(...asked);
  return "ok" in checked && checked.ok ? undefined : checked;
}

type Checked = Awaited<ReturnType<typeof checkoutProblem>>;

const reasonOf = (found: Checked): string | undefined =>
  found !== undefined && "reason" in found ? found.reason : undefined;

const check = async (): Promise<string | undefined> =>
  reasonOf(await checkoutProblem(repository, order(), snapshot(), RULES));

describe.skipIf(
  skipsOnWindows("file-system", "the rules read POSIX modes and links"),
)("the prepared checkout", () => {
  test("a clean worktree of loose objects is accepted", async () => {
    expect(await check()).toBeUndefined();
  });

  async function convertedCheckout(
    name: string,
    attributes: string,
    content: Buffer | string,
    checkWorktree: (
      workspace: string,
      verify: () => Promise<string | undefined>,
    ) => Promise<void>,
    config?: readonly [string, string],
  ) {
    const working = join(scratch, "converted");
    try {
      if (config) git(repository, ["config", ...config]);
      writeFileSync(join(repository, ".gitattributes"), attributes);
      writeFileSync(join(repository, name), content);
      git(repository, ["add", "--", ".gitattributes", name]);
      git(repository, ["commit", "-qm", "converted"]);
      const at = git(repository, ["rev-parse", "HEAD"]);
      git(repository, ["worktree", "add", "--detach", working, at]);
      const verify = async () =>
        reasonOf(
          await checkoutProblem(
            working,
            order({ headSha: at }),
            snapshot(),
            RULES,
          ),
        );
      await checkWorktree(working, verify);
    } finally {
      git(repository, ["worktree", "remove", "--force", working]);
      git(repository, ["reset", "--hard", head]);
      if (config) git(repository, ["config", "--unset", config[0]]);
    }
  }

  test.each([
    ["line.cmd", "*.cmd text eol=crlf", "first\r\nsecond\r\n", undefined],
    ["line.eml", "*.eml text=auto eol=crlf", "first\r\nsecond\r\n", undefined],
    ["line.txt", "*.txt text", "first\r\nsecond\r\n", ["core.eol", "crlf"]],
    [
      "line.txt",
      "# no attributes",
      "first\r\nsecond\r\n",
      ["core.autocrlf", "true"],
    ],
    ["id.txt", "*.txt ident", "$Id$\n", undefined],
    [
      "utf.txt",
      "*.txt text working-tree-encoding=UTF-16LE",
      Buffer.from("first\nsecond\n", "utf16le"),
      undefined,
    ],
  ] as const)(
    "accepts Git's checkout of %s and rejects its raw blob",
    async (name, attr, content, config) => {
      await convertedCheckout(
        name,
        `${attr}\n`,
        content,
        async (working, verify) => {
          expect(await verify()).toBeUndefined();
          writeFileSync(
            join(working, name),
            `${git(repository, ["cat-file", "blob", `HEAD:${name}`])}\n`,
          );
          expect(await verify()).toContain(`${name} changed`);
        },
        config,
      );
    },
  );

  test("uses committed attributes even if the working tree and local overrides disagree", async () => {
    await convertedCheckout(
      "line.cmd",
      "*.cmd text eol=crlf\n",
      "first\r\n",
      async (working, verify) => {
        const override = join(repository, ".git", "info", "attributes");
        writeFileSync(override, "*.cmd -text\n");
        try {
          expect(await verify()).toBeUndefined();
          writeFileSync(join(working, "line.cmd"), "first\n");
          writeFileSync(join(working, ".gitattributes"), "*.cmd -text\n");
          expect(await verify()).toMatch(
            /(?:line\.cmd|\.gitattributes) changed/,
          );
        } finally {
          unlinkSync(override);
        }
      },
    );
  });

  test("refuses a named filter without executing its smudge program", async () => {
    await convertedCheckout(
      "filtered.txt",
      "filtered.txt filter=custom\n",
      "pointer\n",
      async (working, verify) => {
        const sentinel = join(scratch, "filter-was-called");
        git(repository, [
          "config",
          "filter.custom.smudge",
          `touch '${sentinel}' && cat`,
        ]);
        writeFileSync(join(working, "filtered.txt"), "smudged\n");
        try {
          expect(await verify()).toContain(
            "filtered.txt which uses the external Git filter custom",
          );
          expect(() => readFileSync(sentinel)).toThrow();
        } finally {
          git(repository, ["config", "--unset", "filter.custom.smudge"]);
        }
      },
    );
  });

  test("a path whose filter this host does not have is Git's checkout only with the committed bytes", async () => {
    await convertedCheckout(
      "filtered.txt",
      "filtered.txt filter=absent text eol=crlf\n",
      "pointer\r\n",
      async (working, verify) => {
        expect(await verify()).toBeUndefined();
        writeFileSync(join(working, "filtered.txt"), "pointed\r\n");
        expect(await verify()).toContain(
          "filtered.txt which uses the external Git filter absent",
        );
      },
    );
  });

  test("reads the committed blobs from a repository it cannot write to", async () => {
    await convertedCheckout(
      "line.cmd",
      "*.cmd text eol=crlf\n",
      "first\r\n",
      async (_working, verify) => {
        // Git renames a pack into place, so one begun in the repository also
        // fails when the temporary directory is on another filesystem.
        const packs = join(repository, ".git", "objects", "pack");
        chmodSync(packs, 0o500);
        try {
          expect(await verify()).toBeUndefined();
        } finally {
          chmodSync(packs, 0o700);
        }
      },
    );
  });

  test("autocrlf accepts a large binary Git checks out unchanged", async () => {
    await convertedCheckout(
      "large.bin",
      "# let Git detect binary files\n",
      Buffer.alloc((64 << 20) + 1),
      async (_working, verify) => expect(await verify()).toBeUndefined(),
      ["core.autocrlf", "true"],
    );
  }, 20_000);

  test("a CRLF patch from the agent's Git view applies to canonical blobs", async () => {
    await convertedCheckout(
      "line.txt",
      "# no per-path rules\n",
      "old\r\nsecond\r\n",
      async (working) => {
        const at = git(repository, ["rev-parse", "HEAD"]);
        const checked = await verifyCheckout(
          working,
          order({ headSha: at }),
          snapshot(),
          RULES,
        );
        if (!("ok" in checked) || !checked.ok)
          throw new Error("checkout refused");
        const gitView = join(scratch, "agent-git");
        const publisher = join(scratch, "publisher-git");
        mkdirSync(gitView);
        expect(
          writeGitView(
            checked.value.binding,
            working,
            gitView,
            join(repository, ".git", "objects"),
          ).ok,
        ).toBe(true);
        const agent = (args: string[]) =>
          git(working, [
            "--git-dir",
            join(gitView, "worktrees", "converted"),
            "--work-tree",
            working,
            ...args,
          ]);
        writeFileSync(join(working, "line.txt"), "new\r\nupdated\r\n");
        agent(["add", "--", "line.txt"]);
        const patch = agent(["diff", "--cached", "--binary", at, "--"]);
        git(scratch, ["clone", "-q", "--bare", repository, publisher]);
        git(publisher, ["read-tree", at]);
        git(
          publisher,
          ["apply", "--cached", "--whitespace=nowarn", "-"],
          `${patch}\n`,
        );
        expect(git(publisher, ["rev-parse", ":line.txt"])).toBe(
          git(publisher, ["hash-object", "--stdin"], "new\nupdated\n"),
        );
      },
      ["core.autocrlf", "true"],
    );
  });

  test("a clean worktree of packed objects is accepted", async () => {
    git(repository, ["gc", "-q"]);
    expect(await check()).toBeUndefined();
  });

  test("a commit the repository does not hold is refused", async () => {
    const reason = reasonOf(
      await checkoutProblem(
        repository,
        order({ headSha: "c".repeat(40) }),
        snapshot(),
        RULES,
      ),
    );
    expect(reason).toContain("the workspace is at");
    expect(reason).toContain("not the order's");
  });

  test("a reflected object that is not a commit is refused", async () => {
    const blob = git(repository, ["rev-parse", `${head}:a.txt`]);
    const headFile = join(repository, ".git", "HEAD");
    const saved = git(repository, ["symbolic-ref", "HEAD"]);
    writeFileSync(headFile, `${blob}\n`);
    try {
      const reason = reasonOf(
        await checkoutProblem(
          repository,
          order({ headSha: blob }),
          snapshot(),
          RULES,
        ),
      );
      expect(reason).toContain(`has a blob at the checked-out commit ${blob}`);
    } finally {
      git(repository, ["symbolic-ref", "HEAD", saved]);
    }
  });

  test("a staged change is refused", async () => {
    writeFileSync(join(repository, "a.txt"), "changed\n");
    git(repository, ["add", "a.txt"]);
    try {
      expect(await check()).toContain("staged");
    } finally {
      git(repository, ["reset", "-q", "--hard", "HEAD"]);
    }
  });

  test("a changed file is refused", async () => {
    writeFileSync(join(repository, "a.txt"), "changed\n");
    try {
      expect(await check()).toContain("a.txt changed");
    } finally {
      git(repository, ["reset", "-q", "--hard", "HEAD"]);
    }
  });

  test("a changed mode is refused", async () => {
    chmodSync(join(repository, "run.sh"), 0o644);
    try {
      expect(await check()).toContain("run.sh changed");
    } finally {
      git(repository, ["reset", "-q", "--hard", "HEAD"]);
    }
  });

  test("a missing file is refused", async () => {
    unlinkSync(join(repository, "a.txt"));
    try {
      expect(await check()).toContain("is missing a.txt");
    } finally {
      git(repository, ["reset", "-q", "--hard", "HEAD"]);
    }
  });

  test("an untracked file is refused", async () => {
    writeFileSync(join(repository, "earlier.txt"), "earlier work\n");
    try {
      expect(await check()).toContain("untracked file earlier.txt");
    } finally {
      unlinkSync(join(repository, "earlier.txt"));
    }
  });

  test("more than one installed forge makes the repository ambiguous", async () => {
    const reason = reasonOf(
      await checkoutProblem(repository, order(), snapshot(), {
        forges: [FORGES[0] as string, "other.example"],
        dependencyDirs: [],
      }),
    );
    expect(reason).toContain("more than one installed forge");
  });

  test("a gitlink with a directory present is refused", async () => {
    const saved = git(repository, ["rev-parse", "HEAD"]);
    try {
      git(repository, [
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${saved},sub`,
      ]);
      git(repository, ["commit", "-q", "-m", "gitlink"]);
      const linked = git(repository, ["rev-parse", "HEAD"]);
      mkdirSync(join(repository, "sub"), { recursive: true });
      const reason = reasonOf(
        await checkoutProblem(
          repository,
          order({ headSha: linked }),
          snapshot(),
          RULES,
        ),
      );
      expect(reason).toContain("has a gitlink at sub");
    } finally {
      git(repository, ["reset", "-q", "--hard", saved]);
      rmSync(join(repository, "sub"), { recursive: true, force: true });
    }
  });

  test("an object stored under another name is refused", () => {
    const name = "f".repeat(40);
    const dir = join(repository, ".git", "objects", name.slice(0, 2));
    const path = join(dir, name.slice(2));
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, deflateSync(Buffer.from("blob 5\0other")));
    try {
      const read = new GitObjects(join(repository, ".git")).read(name);
      expect(read.ok).toBe(false);
      expect(read.ok ? "" : read.problem).toContain("corrupt");
    } finally {
      unlinkSync(path);
    }
  });

  test("a loose object that inflates past the size bound is refused", async () => {
    const huge = Buffer.alloc(64 * 1024 * 1024 + 129);
    const name = "a".repeat(40);
    const dir = join(repository, ".git", "objects", name.slice(0, 2));
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name.slice(2)), deflateSync(huge));
    const read = new GitObjects(join(repository, ".git")).read(name);
    expect(read.ok).toBe(false);
    expect(read.ok ? "" : read.problem).toContain("larger than");
  });

  test("a checkpoint refusal stops the worktree check", async () => {
    const stop = refuse("deadline-passed", "the order's deadline passed");
    let calls = 0;
    const found = await checkoutProblem(
      repository,
      order(),
      snapshot(),
      RULES,
      () => (++calls > 1 ? stop : undefined),
    );
    expect(found).toBe(stop);
    expect(calls).toBeGreaterThan(1);
  });

  test("an index of version 4 with long and non-ASCII paths is read as git wrote it", async () => {
    const before = git(repository, ["rev-parse", "HEAD"]);
    try {
      for (const name of [`${"d".repeat(200)}.txt`, "é1.txt", "ê2.txt"])
        writeFileSync(join(repository, name), name);
      git(repository, ["add", "."]);
      git(repository, ["commit", "-q", "-m", "long paths"]);
      git(repository, ["update-index", "--index-version", "4"]);
      const index = readFileSync(join(repository, ".git", "index"));
      expect(index.readUInt32BE(4)).toBe(4);
      const at = git(repository, ["rev-parse", "HEAD"]);
      expect(
        reasonOf(
          await checkoutProblem(
            repository,
            order({ headSha: at }),
            snapshot(),
            RULES,
          ),
        ),
      ).toBeUndefined();
    } finally {
      git(repository, ["reset", "-q", "--hard", before]);
      git(repository, ["update-index", "--index-version", "2"]);
    }
  });

  test("a metadata file that is a FIFO is refused without blocking", async () => {
    const headFile = join(repository, ".git", "HEAD");
    const saved = readFileSync(headFile);
    unlinkSync(headFile);
    expectSpawnExit(
      Bun.spawnSync(["mkfifo", headFile], { stdout: "pipe", stderr: "pipe" }),
      0,
      "mkfifo",
    );
    try {
      const started = performance.now();
      const reason = await check();
      expect(performance.now() - started).toBeLessThan(5_000);
      expect(reason).toContain("not a regular file");
    } finally {
      unlinkSync(headFile);
      writeFileSync(headFile, saved);
    }
  });

  test("a metadata file that is a link is refused", async () => {
    const headFile = join(repository, ".git", "HEAD");
    const target = join(repository, ".git", "real-head");
    const saved = readFileSync(headFile);
    writeFileSync(target, saved);
    unlinkSync(headFile);
    symlinkSync(target, headFile);
    try {
      expect(await check()).toContain("ELOOP");
    } finally {
      unlinkSync(headFile);
      unlinkSync(target);
      writeFileSync(headFile, saved);
    }
  });

  test("the handoff refuses a checkout whose head switched after the scan", async () => {
    const checked = await verifyCheckout(
      repository,
      order(),
      snapshot(),
      RULES,
    );
    expect("ok" in checked && checked.ok).toBe(true);
    if (!("ok" in checked) || !checked.ok) return;
    const headFile = join(repository, ".git", "HEAD");
    const saved = readFileSync(headFile);
    try {
      writeFileSync(headFile, `${base}\n`);
      const drift = checked.value.confirm();
      expect(reasonOf(drift)).toContain(`is now at ${base}`);
    } finally {
      writeFileSync(headFile, saved);
    }
  });

  test("the handoff refuses a working tree file changed after the scan", async () => {
    const checked = await verifyCheckout(
      repository,
      order(),
      snapshot(),
      RULES,
    );
    expect("ok" in checked && checked.ok).toBe(true);
    if (!("ok" in checked) || !checked.ok) return;
    const file = join(repository, "a.txt");
    const saved = readFileSync(file);
    try {
      writeFileSync(file, "changed after the scan\n");
      expect(reasonOf(checked.value.confirm())).toContain(
        "a.txt changed since it was verified",
      );
    } finally {
      writeFileSync(file, saved);
    }
  });

  test("the handoff refuses a changed index after the scan", async () => {
    const checked = await verifyCheckout(
      repository,
      order(),
      snapshot(),
      RULES,
    );
    expect("ok" in checked && checked.ok).toBe(true);
    if (!("ok" in checked) || !checked.ok) return;
    const file = join(repository, ".git", "index");
    const saved = readFileSync(file);
    try {
      writeFileSync(file, Buffer.concat([saved, Buffer.from([0])]));
      expect(reasonOf(checked.value.confirm())).toContain(
        "changed its index since it was verified",
      );
    } finally {
      writeFileSync(file, saved);
    }
  });

  test("the handoff refuses a changed origin config after the scan", async () => {
    const checked = await verifyCheckout(
      repository,
      order(),
      snapshot(),
      RULES,
    );
    expect("ok" in checked && checked.ok).toBe(true);
    if (!("ok" in checked) || !checked.ok) return;
    const file = join(repository, ".git", "config");
    const saved = readFileSync(file);
    try {
      writeFileSync(
        file,
        '[remote "origin"]\n\turl = https://other.example/acme/app.git\n',
      );
      expect(reasonOf(checked.value.confirm())).toContain(
        "is not the installed forge",
      );
    } finally {
      writeFileSync(file, saved);
    }
  });

  test("the handoff stops at the checkpoint before revalidating", async () => {
    const checked = await verifyCheckout(
      repository,
      order(),
      snapshot(),
      RULES,
    );
    expect("ok" in checked && checked.ok).toBe(true);
    if (!("ok" in checked) || !checked.ok) return;
    const stop = refuse("deadline-passed", "the order's deadline passed");
    expect(checked.value.confirm(() => stop)).toBe(stop);
  });

  test("the launch handoff refuses a program, a plugin or a head that changed after the checks", async () => {
    const program = join(scratch, "agent");
    const pluginRoot = join(scratch, "plugin");
    const skill = join(pluginRoot, "skill.md");
    const headFile = join(repository, ".git", "HEAD");
    mkdirSync(pluginRoot);
    writeFileSync(program, "tested program");
    writeFileSync(skill, "tested skill");
    const pinned = programDigest(program, "codex");
    const locked = pluginTreeDigest(pluginRoot);
    if (!pinned.ok || !locked.ok) throw new Error("no digest for the fixture");
    const tool = {
      id: "codex",
      program,
      programDigest: pinned.value,
      pluginRoot,
    };
    const installed = {
      record: {
        tools: [tool],
        forges: FORGES.map((host) => ({ host })),
        plugin: { path: pluginRoot, digest: locked.value },
      },
      manifest: {
        parts: { plugin: { tools: ["codex"], tree: locked.value } },
      },
    } as unknown as Installed;
    const prepared = {
      workspace: repository,
      snapshot: snapshot(),
      tool,
    } as unknown as Prepared;
    const verified = await verifyLaunch(order(), prepared, installed);
    if (!("ok" in verified) || !verified.ok)
      throw new Error(`the launch was not verified: ${reasonOf(verified)}`);
    const confirm = () => reasonOf(verified.value.confirm());
    expect(confirm()).toBeUndefined();
    for (const [path, changed, reason] of [
      [program, "another program", "changed after the install"],
      [skill, "another skill", "was changed after the install"],
      [headFile, `${base}\n`, `is now at ${base}`],
    ] as const) {
      const saved = readFileSync(path);
      writeFileSync(path, changed);
      expect(confirm()).toContain(reason);
      writeFileSync(path, saved);
      expect(confirm()).toBeUndefined();
    }
  });
});
