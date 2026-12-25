/**
 * The worktrees kind on a worktree Claude Code's agent tool made under the
 * clone's `.claude/worktrees`: found though no declared root holds it,
 * collected with git once every proof passes, and kept, with the branch it
 * holds named, while its pull request is open or it holds work no remote has.
 *
 * The fixture these tests build on lives in `agent-worktree-fixture.ts`, with
 * the verifier declarations the content-verifier tests share.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import { shellQuote } from "../../../../plugin/shared/cli.ts";
import { dump } from "../../../../plugin/shared/yaml.ts";
import type { Receipt } from "../../../../packages/harness/src/gc/types.ts";
import {
  cleanupFixtures,
  declareVerifier,
  expectVerifiedFile,
  type Fixture,
  gc,
  idle,
  line,
  recordingVerifier,
  setup,
} from "./agent-worktree-fixture.ts";

afterAll(cleanupFixtures);

describe.skipIf(
  skipsOnWindows(
    "git-bash",
    "the fixture remote is served through a shell script as the SSH command, and the remove hook is one",
  ),
)("worktrees the agent tool made", () => {
  test("a clean one whose pull request merged is found outside the declared roots and collected with git", () => {
    const f = setup();
    idle(f);
    expect(line(gc(f, []))).toMatchObject({
      resource: f.tree,
      outcome: "would-collect",
      reason: expect.stringContaining("an agent tool's worktree"),
      details: { runtime: "agent-tool" },
    });
    const collected = line(gc(f, ["--collect"]));
    expect(collected).toMatchObject({
      outcome: "collected",
      reason: expect.stringContaining(
        "ran .config/worktree-hooks/remove, parked reflection findings, git worktree remove",
      ),
      proof: expect.stringContaining("pull request merged"),
      details: { runtime: "agent-tool", parked: true },
    });
    expect(readFileSync(join(f.root, "hook-ran"), "utf8")).toContain(f.tree);
    expect(existsSync(f.tree)).toBe(false);
    expect(f.command(["git", "worktree", "list"])).not.toContain("agent-a1");
  }, 60_000);

  test("a declared regenerable build output is collected from base configuration and its receipt names the rule", () => {
    const f = setup(["dist"]);
    mkdirSync(join(f.tree, "dist"));
    writeFileSync(join(f.tree, "dist", "bundle.js"), "rebuilt output");
    // Neither checkout's config can replace the declaration fetched from main.
    writeFileSync(
      join(f.repo, ".config/jig.yaml"),
      dump({ gc: { kinds: ["worktrees"], regenerable_paths: [] } }),
    );
    idle(f);
    expect(line(gc(f, ["--collect"]))).toMatchObject({
      outcome: "collected",
      details: { setAside: [{ path: "dist/", rule: "regenerable-path" }] },
    });
    expect(existsSync(f.tree)).toBe(false);
  }, 60_000);

  test.skipIf(process.platform !== "linux")(
    "a verified file is preserved, since a removal cannot exclude writers, and other files stay protected",
    () => {
      const f = setup(undefined, true);
      writeFakeProgram(
        f.verifier,
        `#!${process.execPath}\nprocess.exit(await Bun.file(process.argv.at(-1)).text() === "generated" ? 0 : 1);\n`,
      );
      mkdirSync(join(f.tree, "output"));
      writeFileSync(join(f.tree, "output/generated"), "generated");
      idle(f);
      const preserved = line(gc(f, []));
      expect(preserved.outcome).toBe("finding");
      expect(preserved.reason).toContain(
        "verified file output/generated is preserved",
      );
      expect(preserved.reason).toContain("cannot exclude writers");
      expect(preserved.details).toMatchObject({
        setAside: [{ path: "output/generated", rule: "verified-file" }],
        verifiedFiles: [{ path: "output/generated", outcome: "verified" }],
      });
      writeFileSync(join(f.tree, "output/note"), "local data");
      idle(f);
      expect(line(gc(f, ["--collect"])).outcome).toBe("finding");
      expect(existsSync(join(f.tree, "output/generated"))).toBe(true);
      expect(readFileSync(join(f.tree, "output/generated"), "utf8")).toBe(
        "generated",
      );
    },
    60_000,
  );

  test("a verifier outside the machine's trusted installation roots never runs", () => {
    const f = setup(undefined, true);
    const ran = join(f.root, "untrusted-verifier-ran");
    recordingVerifier(f.verifier, ran);
    writeFileSync(
      join(f.user, ".jig", "jig.yaml"),
      dump({
        gc: {
          ...f.machine,
          verifier_roots: [join(f.root, "trusted-elsewhere")],
        },
      }),
    );
    expectVerifiedFile(f, "unavailable");
    expect(existsSync(ran)).toBe(false);
  }, 60_000);

  test("a verifier with another hard link is refused, since a checkout can change it through the alias", () => {
    const f = setup(undefined, true);
    const ran = join(f.root, "linked-verifier-ran");
    recordingVerifier(f.verifier, ran);
    linkSync(f.verifier, join(f.root, "verifier-alias"));
    expectVerifiedFile(f, "unavailable");
    expect(existsSync(ran)).toBe(false);
  }, 60_000);

  test("a verifier writable by group or others is refused, since a checkout can change it through a link", () => {
    const f = setup(undefined, true);
    const ran = join(f.root, "writable-verifier-ran");
    recordingVerifier(f.verifier, ran);
    chmodSync(f.verifier, 0o777);
    expectVerifiedFile(f, "unavailable");
    expect(existsSync(ran)).toBe(false);
  }, 60_000);

  test("a verifier beneath a group-writable directory in the trusted chain is refused", () => {
    const f = setup(undefined, true);
    const install = join(f.root, "trusted-install");
    const elsewhere = join(install, "verify-output");
    const ran = join(f.root, "chain-verifier-ran");
    mkdirSync(install, { recursive: true });
    recordingVerifier(elsewhere, ran);
    chmodSync(install, 0o777);
    // The fetched base declaration names the verifier too, so only the
    // protection of the directories above it can refuse it.
    declareVerifier(f, elsewhere, {
      message: "declare a verifier below a writable directory",
    });
    expectVerifiedFile(f, "unavailable");
    expect(existsSync(ran)).toBe(false);
  }, 60_000);

  test("a verifier below a subdirectory of a group-writable trusted root is refused, since the root itself is on the chain", () => {
    const f = setup(undefined, true);
    const install = join(f.root, "trusted-install");
    const subdirectory = join(install, "bin");
    const elsewhere = join(subdirectory, "verify-output");
    const ran = join(f.root, "nested-chain-verifier-ran");
    mkdirSync(subdirectory, { recursive: true });
    recordingVerifier(elsewhere, ran);
    // The fetched base declaration names the verifier too, and the root's
    // subdirectory keeps its own protection, so only the root check can
    // refuse it.
    declareVerifier(f, elsewhere, {
      roots: [install],
      message:
        "declare a verifier below a writable root's protected subdirectory",
    });
    chmodSync(subdirectory, 0o755);
    chmodSync(install, 0o777);
    expectVerifiedFile(f, "unavailable");
    expect(existsSync(ran)).toBe(false);
  }, 60_000);

  test.skipIf(process.platform !== "linux")(
    "a verifier below a protected subdirectory of a protected trusted root still runs",
    () => {
      const f = setup(undefined, true);
      const install = join(f.root, "trusted-install");
      const subdirectory = join(install, "bin");
      const elsewhere = join(subdirectory, "verify-output");
      const ran = join(f.root, "nested-protected-verifier-ran");
      mkdirSync(subdirectory, { recursive: true });
      recordingVerifier(elsewhere, ran);
      declareVerifier(f, elsewhere, {
        roots: [install],
        message:
          "declare a verifier below a protected root's protected subdirectory",
      });
      chmodSync(subdirectory, 0o755);
      chmodSync(install, 0o700);
      expectVerifiedFile(f, "verified");
      expect(existsSync(ran)).toBe(true);
    },
    60_000,
  );

  /**
   * A protected trusted root at `shared/trusted-install`, whose parent
   * `shared` carries `parentMode`, holding a recording verifier.
   */
  function verifierBelowParent(f: Fixture, parentMode: number, ran: string) {
    const shared = join(f.root, "shared");
    const install = join(shared, "trusted-install");
    const elsewhere = join(install, "verify-output");
    mkdirSync(install, { recursive: true });
    recordingVerifier(elsewhere, ran);
    // The fetched base declaration names the verifier too, and the root and
    // everything below it keep their protection, so only the directories
    // above the root can refuse it.
    declareVerifier(f, elsewhere, {
      roots: [install],
      message: "declare a verifier below a protected root in a shared parent",
    });
    chmodSync(install, 0o700);
    chmodSync(shared, parentMode);
  }

  test("a verifier below a protected trusted root whose parent others can write is refused, since the root can be swapped", () => {
    const f = setup(undefined, true);
    const ran = join(f.root, "parent-writable-verifier-ran");
    verifierBelowParent(f, 0o777, ran);
    expectVerifiedFile(f, "unavailable");
    expect(existsSync(ran)).toBe(false);
  }, 60_000);

  test.skipIf(process.platform !== "linux")(
    "a verifier below a protected trusted root whose writable parent is sticky still runs",
    () => {
      const f = setup(undefined, true);
      const ran = join(f.root, "parent-sticky-verifier-ran");
      verifierBelowParent(f, 0o1777, ran);
      expectVerifiedFile(f, "verified");
      expect(existsSync(ran)).toBe(true);
    },
    60_000,
  );

  test("on non-Linux platforms, a protected verifier is unavailable and keeps the worktree", () => {
    const f = setup(["output"], true);
    const ran = join(f.root, "non-linux-verifier-ran");
    recordingVerifier(f.verifier, ran);
    mkdirSync(join(f.tree, "output"));
    writeFileSync(join(f.tree, "output/generated"), "generated");
    idle(f);
    const kept = line(gc(f, ["--collect"], "darwin"));
    expect(kept).toMatchObject({
      outcome: "finding",
      reason: expect.stringContaining(
        "ignored file output/generated failed content proof: unavailable",
      ),
      details: {
        verifiedFiles: [{ path: "output/generated", outcome: "unavailable" }],
      },
    });
    expect(existsSync(ran)).toBe(false);
    expect(existsSync(f.tree)).toBe(true);
    expect(readFileSync(join(f.tree, "output/generated"), "utf8")).toBe(
      "generated",
    );
    // On Linux, the same protected verifier runs, proving only the platform
    // boundary refused it above.
    if (process.platform === "linux") {
      expect(line(gc(f, []))).toMatchObject({
        outcome: "finding",
        details: {
          verifiedFiles: [{ path: "output/generated", outcome: "verified" }],
        },
      });
      expect(existsSync(ran)).toBe(true);
    }
  }, 60_000);

  test.skipIf(process.platform !== "linux")(
    "a verifier runs from a private copy, not the authorized pathname",
    () => {
      const f = setup(undefined, true);
      const executedAt = join(f.root, "verifier-path");
      writeFakeProgram(
        f.verifier,
        `#!/bin/sh\nprintf '%s' "$0" > ${JSON.stringify(executedAt)}\nexit 0\n`,
      );
      mkdirSync(join(f.tree, "output"));
      writeFileSync(join(f.tree, "output/generated"), "generated");
      idle(f);
      expect(line(gc(f, []))).toMatchObject({
        outcome: "finding",
        details: {
          verifiedFiles: [{ path: "output/generated", outcome: "verified" }],
        },
      });
      const executed = readFileSync(executedAt, "utf8");
      expect(executed).toContain("jig-gc-verify-");
      expect(executed).not.toBe(f.verifier);
    },
    60_000,
  );

  test("a trusted root that holds the declared worktree roots never authorizes a verifier there", () => {
    const f = setup(undefined, true);
    const trees = join(f.root, "worktrees");
    const elsewhere = join(trees, "other", "verify-output");
    const ran = join(f.root, "worktree-verifier-ran");
    mkdirSync(dirname(elsewhere), { recursive: true });
    recordingVerifier(elsewhere, ran);
    // The fetched base declaration names the same verifier, so the pair is
    // confirmed; only the trusted root decides whether it may run.
    declareVerifier(f, elsewhere, {
      roots: [trees],
      worktreeRoots: [trees],
      message: "declare the verifier under a worktree root",
    });
    expectVerifiedFile(f, "unavailable");
    expect(existsSync(ran)).toBe(false);
  }, 60_000);

  test("a trusted root that holds a linked checkout outside every declared or derived root never authorizes a verifier there", () => {
    const f = setup(undefined, true);
    const outside = join(f.root, "linked-outside");
    const elsewhere = join(outside, "verify-output");
    const ran = join(f.root, "outside-verifier-ran");
    f.command(["git", "worktree", "add", "-b", "outside", outside]);
    recordingVerifier(elsewhere, ran);
    // The fetched base declaration names the same verifier, so the pair is
    // confirmed; the linked checkout lies outside every declared or derived
    // root, so only the inventory can name it for exclusion.
    declareVerifier(f, elsewhere, {
      roots: [f.root],
      message: "declare the verifier in a linked checkout outside the roots",
    });
    expectVerifiedFile(f, "unavailable");
    expect(existsSync(ran)).toBe(false);
  }, 60_000);

  test("a trusted root that holds another repository's checkout never authorizes a verifier there", () => {
    const f = setup(undefined, true);
    const other = join(f.root, "other-checkout");
    const elsewhere = join(other, "verify-output");
    const ran = join(f.root, "other-checkout-verifier-ran");
    mkdirSync(other);
    f.command(["git", "init", "--initial-branch=main", other], other);
    recordingVerifier(elsewhere, ran);
    // The fetched base declaration names the same verifier, so the pair is
    // confirmed; the checkout belongs to no installed repository, so only
    // the executable's own ancestry can tell it is checkout content.
    declareVerifier(f, elsewhere, {
      roots: [f.root],
      message: "declare a verifier in another repository's checkout",
    });
    expectVerifiedFile(f, "unavailable");
    expect(existsSync(ran)).toBe(false);
  }, 60_000);

  test.skipIf(process.platform !== "linux")(
    "report keeps a rejected file, verifier error, or non-regular replacement",
    () => {
      const f = setup(undefined, true);
      mkdirSync(join(f.tree, "output"));
      const candidate = join(f.tree, "output/generated");
      writeFileSync(candidate, "locally authored");
      const kept = (outcome: string) => {
        idle(f);
        expect(line(gc(f, []))).toMatchObject({
          outcome: "finding",
          details: { verifiedFiles: [{ path: "output/generated", outcome }] },
        });
      };
      writeFakeProgram(f.verifier, "#!/bin/sh\nexit 1\n");
      kept("rejected");
      writeFakeProgram(f.verifier, "#!/bin/sh\nexit 2\n");
      kept("verifier-error");
      rmSync(candidate);
      mkdirSync(candidate);
      kept("not-a-regular-file");
      rmSync(candidate, { recursive: true });
      symlinkSync(join(f.tree, "change.txt"), candidate);
      kept("not-a-regular-file");
    },
    60_000,
  );

  test.skipIf(process.platform !== "linux")(
    "report keeps an ignored file when its verifier exceeds the deadline",
    () => {
      const f = setup(undefined, true);
      mkdirSync(join(f.tree, "output"));
      writeFileSync(join(f.tree, "output/generated"), "generated");
      writeFakeProgram(
        f.verifier,
        `#!${process.execPath}\nsetInterval(() => {}, 1_000);\n`,
      );
      idle(f);
      expect(line(gc(f, []))).toMatchObject({
        outcome: "finding",
        details: {
          verifiedFiles: [{ path: "output/generated", outcome: "timed-out" }],
        },
      });
    },
    60_000,
  );

  test.skipIf(process.platform !== "linux")(
    "report keeps a file that changes while its earlier bytes are being verified",
    () => {
      const f = setup(undefined, true);
      mkdirSync(join(f.tree, "output"));
      const candidate = join(f.tree, "output/generated");
      writeFileSync(candidate, "generated");
      writeFakeProgram(
        f.verifier,
        `#!${process.execPath}
const content = await Bun.file(process.argv.at(-1)).text();
await Bun.write(${JSON.stringify(candidate)}, "new local data");
process.exit(content === "generated" ? 0 : 1);
`,
      );
      idle(f);
      expect(line(gc(f, []))).toMatchObject({
        outcome: "finding",
        details: {
          verifiedFiles: [{ path: "output/generated", outcome: "changed" }],
        },
      });
      expect(readFileSync(candidate, "utf8")).toBe("new local data");
    },
    60_000,
  );

  test("an undeclared ignored note beside a declared output keeps the worktree", () => {
    const f = setup(["dist"]);
    mkdirSync(join(f.tree, "dist"));
    writeFileSync(join(f.tree, "dist", "bundle.js"), "rebuilt output");
    writeFileSync(join(f.tree, "private-note"), "keep this");
    idle(f);
    const kept = line(gc(f, ["--collect"]));
    expect(kept.outcome).toBe("finding");
    expect(kept.reason).toContain("private-note");
    expect(kept.details).toMatchObject({
      setAside: [{ path: "dist/", rule: "regenerable-path" }],
    });
    expect(readFileSync(join(f.tree, "private-note"), "utf8")).toBe(
      "keep this",
    );
  }, 60_000);

  test("the default tool cache needs no repository declaration", () => {
    const f = setup();
    mkdirSync(join(f.tree, ".fallow"));
    writeFileSync(join(f.tree, ".fallow", "cache.bin"), "rebuilt cache");
    idle(f);
    expect(line(gc(f, ["--collect"]))).toMatchObject({
      outcome: "collected",
      details: { setAside: [{ path: ".fallow/", rule: "regenerable-path" }] },
    });
    expect(existsSync(f.tree)).toBe(false);
  }, 60_000);

  test("an ignored link to a tracked directory of the same worktree is collected and its receipt names the rule", () => {
    const f = setup();
    mkdirSync(join(f.tree, "dist", "skills"), { recursive: true });
    symlinkSync(
      "../../.config/worktree-hooks",
      join(f.tree, "dist", "skills", "hooks"),
    );
    idle(f);
    expect(line(gc(f, ["--collect"]))).toMatchObject({
      outcome: "collected",
      details: {
        setAside: [{ path: "dist/skills/hooks", rule: "tracked-link" }],
      },
    });
    expect(existsSync(f.tree)).toBe(false);
  }, 60_000);

  test("an ignored link out of the worktree keeps it", () => {
    const f = setup();
    mkdirSync(join(f.tree, "dist"));
    symlinkSync(join(f.repo, ".config"), join(f.tree, "dist", "config"));
    idle(f);
    const kept = line(gc(f, ["--collect"]));
    expect(kept.outcome).toBe("finding");
    expect(kept.reason).toContain("dist/");
    expect(existsSync(f.tree)).toBe(true);
  }, 60_000);

  test("a detached one whose commit a merged pull request brought in is collected, its branch kept", () => {
    const f = setup();
    f.command(["git", "switch", "--detach"], f.tree);
    idle(f);
    const collected = line(gc(f, ["--collect"]));
    expect(collected.outcome).toBe("collected");
    expect(existsSync(f.tree)).toBe(false);
    expect(f.command(["git", "branch", "--list", "topic"])).toContain("topic");
  }, 60_000);

  test("a clean detached one with no pull request and no commit the base lacks is collected", () => {
    const f = setup();
    f.command(["git", "switch", "--detach", "main"], f.tree);
    f.forge("NONE");
    idle(f);
    expect(line(gc(f, []))).toMatchObject({
      outcome: "would-collect",
      reason: expect.stringContaining("holds no commit the base lacks"),
    });
    expect(line(gc(f, ["--collect"])).outcome).toBe("collected");
    expect(existsSync(f.tree)).toBe(false);
  }, 60_000);

  test("a detached one that gains a commit after the final proof is kept", () => {
    const f = setup();
    f.command(["git", "switch", "--detach"], f.tree);
    idle(f);
    writeFileSync(join(f.root, "commit-during-hook"), "");
    const kept = line(gc(f, ["--collect"]), 1);
    expect(kept.outcome).toBe("failed");
    expect(kept.reason).toContain("Worktree identity changed");
    expect(existsSync(f.tree)).toBe(true);
    expect(f.command(["git", "-C", f.tree, "log", "-1", "--format=%s"])).toBe(
      "late",
    );
  }, 60_000);

  test("a covered file absent at every check keeps the worktree, since it can appear before the removal", () => {
    const f = setup(["output"], true);
    writeFakeProgram(f.verifier, "#!/bin/sh\nexit 0\n");
    mkdirSync(join(f.tree, "output"));
    idle(f);
    const kept = line(gc(f, ["--collect"]));
    expect(kept.outcome).toBe("finding");
    expect(kept.reason).toContain("the declaration covers output/generated");
    expect(kept.reason).toContain("cannot exclude writers");
    expect(existsSync(f.tree)).toBe(true);
  }, 60_000);

  test("a trusted root that holds the primary checkout never authorizes a verifier there", () => {
    const f = setup(undefined, true);
    const elsewhere = join(f.repo, "output", "verify-output");
    const ran = join(f.root, "checkout-verifier-ran");
    mkdirSync(dirname(elsewhere), { recursive: true });
    recordingVerifier(elsewhere, ran);
    // The fetched base declaration names the same verifier, so the pair is
    // confirmed; only the trusted root decides whether it may run.
    declareVerifier(f, elsewhere, {
      roots: [f.repo],
      message: "declare a verifier in the primary checkout",
    });
    expectVerifiedFile(f, "unavailable");
    expect(existsSync(ran)).toBe(false);
  }, 60_000);

  test("a report never runs a verifier chosen only by the checkout", () => {
    const f = setup(["output"], true);
    const unconfirmed = join(f.root, "unconfirmed-verifier");
    const ran = join(f.root, "unconfirmed-ran");
    writeFakeProgram(unconfirmed, `#!/bin/sh\ntouch "${ran}"\n`);
    writeFileSync(
      join(f.repo, ".config/jig.yaml"),
      dump({
        gc: {
          kinds: ["worktrees"],
          regenerable_paths: ["output"],
          verified_files: { "output/generated": unconfirmed },
        },
      }),
    );
    mkdirSync(join(f.tree, "output"));
    writeFileSync(join(f.tree, "output/generated"), "local data");
    idle(f);
    const report = gc(f, []);
    expectSpawnExit(report, 0);
    const receipt = JSON.parse(report.stdout.toString()) as Receipt;
    expect(receipt.resources).toContainEqual(
      expect.objectContaining({
        resource: f.tree,
        outcome: "finding",
        reason: expect.stringContaining("output/generated"),
      }),
    );
    expect(existsSync(ran)).toBe(false);
  }, 60_000);

  test("a detached one that gains a commit during the final tracked-state scan is kept, the commit with it", () => {
    const f = setup();
    f.command(["git", "switch", "--detach"], f.tree);
    idle(f);
    f.gitAt("scan");
    const kept = line(gc(f, ["--collect"]), 1);
    expect(kept.outcome).toBe("failed");
    expect(kept.reason).toContain("Worktree identity changed");
    expect(readFileSync(join(f.root, "scans"), "utf8")).toBe("2");
    expect(existsSync(f.tree)).toBe(true);
    expect(f.command(["git", "-C", f.tree, "log", "-1", "--format=%s"])).toBe(
      "late",
    );
    expect(
      existsSync(join(f.repo, ".git", "worktrees", "agent-a1", "HEAD.lock")),
    ).toBe(false);
  }, 60_000);

  test("a commit tried on a detached one between the final comparison and the removal is refused, so none is lost", () => {
    const f = setup();
    f.command(["git", "switch", "--detach"], f.tree);
    idle(f);
    f.gitAt("window");
    expect(line(gc(f, ["--collect"])).outcome).toBe("collected");
    const [code, error] = readFileSync(
      join(f.root, "window-commit"),
      "utf8",
    ).split("\n", 2);
    expect(code).not.toBe("0");
    expect(error).toContain("cannot lock ref 'HEAD'");
    expect(existsSync(f.tree)).toBe(false);
  }, 60_000);

  test("a commit of staged work tried in that window is refused, and git keeps the tree with the work", () => {
    const f = setup();
    f.command(["git", "switch", "--detach"], f.tree);
    idle(f);
    f.gitAt("window", true);
    const kept = line(gc(f, ["--collect"]), 1);
    expect(kept.outcome).toBe("failed");
    expect(readFileSync(join(f.root, "window-commit"), "utf8")).toContain(
      "cannot lock ref 'HEAD'",
    );
    expect(readFileSync(join(f.tree, "staged.txt"), "utf8")).toBe(
      "staged in the window\n",
    );
    expect(
      existsSync(join(f.repo, ".git", "worktrees", "agent-a1", "HEAD.lock")),
    ).toBe(false);
  }, 60_000);

  test("one holding an open pull request's branch is kept, naming the branch and how to release it", () => {
    const f = setup();
    f.forge("OPEN");
    idle(f);
    const kept = line(gc(f, ["--collect"]));
    expect(kept.outcome).toBe("refused");
    expect(kept.reason).toContain("branch has an open pull request");
    expect(kept.reason).toContain(
      `it holds branch topic; \`git -C ${shellQuote(f.tree)} switch --detach\``,
    );
    expect(existsSync(join(f.tree, "change.txt"))).toBe(true);
  }, 60_000);

  test("one with uncommitted changes or a commit no remote holds is never touched", () => {
    const dirty = setup();
    writeFileSync(join(dirty.tree, "draft.txt"), "unsaved\n");
    idle(dirty);
    const keptDirty = line(gc(dirty, ["--collect"]));
    expect(keptDirty.outcome).toBe("refused");
    expect(keptDirty.reason).toContain("uncommitted or untracked changes");
    expect(readFileSync(join(dirty.tree, "draft.txt"), "utf8")).toBe(
      "unsaved\n",
    );

    const ahead = setup();
    writeFileSync(join(ahead.tree, "more.txt"), "after the merge\n");
    ahead.command(["git", "add", "more.txt"], ahead.tree);
    ahead.command(["git", "commit", "-m", "more"], ahead.tree);
    idle(ahead);
    const keptAhead = line(gc(ahead, ["--collect"]));
    expect(keptAhead.outcome).toBe("refused");
    expect(keptAhead.reason).toContain(
      "commits are outside remote branches and merged pull request heads",
    );
    expect(existsSync(join(ahead.tree, "more.txt"))).toBe(true);
  }, 120_000);

  test("an lsof warning about a mount outside the tree leaves it proven idle; one about the tree's own mount keeps it unverified", () => {
    const f = setup();
    idle(f);
    const warning = (mount: string) =>
      `lsof: WARNING: can't stat() fuse.portal file system ${mount}\n      Output information may be incomplete.\n`;
    f.lsof(
      `${warning("/run/user/1000/doc")}${warning("/run/docker/netns/default")}`,
    );
    expect(line(gc(f, []))).toMatchObject({ outcome: "would-collect" });
    f.lsof(`${warning("/run/user/1000/doc")}${warning(f.root)}`);
    expect(line(gc(f, []))).toMatchObject({
      outcome: "unverified",
      reason: expect.stringContaining(
        "process holders could not be enumerated: lsof's standard error holds more than warnings about unrelated mounts",
      ),
    });
    // Killed after its warnings, it may not have read a process at all.
    f.lsof(warning("/run/user/1000/doc"), "kill -9 $$");
    expect(line(gc(f, [])).outcome).toBe("unverified");
  }, 60_000);

  test("lsof listing a holder while exiting 1 over unrelated mount warnings reads the tree as held, not unknown", () => {
    const f = setup();
    idle(f);
    // lsof's own output for a worktree a process works in on a host with
    // portal, network-namespace and container mounts: warnings, a listed
    // process, and exit status 1.
    const warnings = [
      ["fuse.portal", "/run/user/1000/doc"],
      ["nsfs", "/run/docker/netns/default"],
      [
        "overlay",
        "/var/lib/docker/rootfs/overlayfs/0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
      ],
    ]
      .map(
        ([type, mount]) =>
          `lsof: WARNING: can't stat() ${type} file system ${mount}\n      Output information may be incomplete.\n`,
      )
      .join("");
    const holder = `printf 'p4242\\nfcwd\\nn%s\\n' '${f.tree}'\nexit 1`;
    f.lsof(warnings, holder);
    expect(line(gc(f, []))).toMatchObject({
      outcome: "refused",
      reason: expect.stringContaining("a process has a working directory"),
    });
    // The same listing beside a warning about the tree's own mount still
    // names a holder: the tree is kept as held.
    f.lsof(
      `${warnings}lsof: WARNING: can't stat() ext4 file system ${f.root}\n      Output information may be incomplete.\n`,
      holder,
    );
    expect(line(gc(f, []))).toMatchObject({
      outcome: "refused",
      reason: expect.stringContaining("a process has a working directory"),
    });
  }, 60_000);

  test("a holder lsof lists only after the remove hook keeps the tree through collection", () => {
    const f = setup();
    idle(f);
    const warning = `lsof: WARNING: can't stat() fuse.portal file system /run/user/1000/doc\n      Output information may be incomplete.\n`;
    // Idle until the remove hook has run, then a process works in the tree.
    f.lsof(
      warning,
      `if [ -e '${join(f.root, "hook-ran")}' ]; then printf 'p4242\\nfcwd\\nn%s\\n' '${f.tree}'; fi\nexit 1`,
    );
    const kept = line(gc(f, ["--collect"]), 1);
    expect(kept).toMatchObject({
      outcome: "failed",
      reason: expect.stringContaining("a process holds the worktree"),
    });
    expect(existsSync(f.tree)).toBe(true);
  }, 60_000);

  test.skipIf(process.platform !== "linux")(
    "a process whose working directory path is too long to read keeps the worktree unverified in a localized environment",
    () => {
      const f = setup();
      idle(f);
      const bin = join(f.root, "bin");
      // Run the real probe shell and simulate find's translated diagnostic.
      rmSync(join(bin, "sh"));
      f.env.LC_ALL = "fr_FR.UTF-8";
      writeFakeProgram(
        join(bin, "find"),
        `#!/bin/sh
printf '/proc/1\\t/\\n/proc/4242\\t\\n'
if [ "$LC_ALL" = C ]; then
  printf '%s\\n' "find: '/proc/4242/cwd': File name too long" >&2
else
  printf '%s\\n' "find: '/proc/4242/cwd': Nom de fichier trop long" >&2
fi
exit 1
`,
      );
      const kept = line(gc(f, ["--collect"]));
      expect(kept).toMatchObject({
        outcome: "unverified",
        reason: expect.stringContaining(
          "process holders could not be enumerated: process 4242's working directory path is too long to read",
        ),
      });
      expect(existsSync(f.tree)).toBe(true);
    },
    60_000,
  );

  test("a clone-wide reflog rewrite keeps the worktree until the idle guard elapses again", () => {
    const f = setup();
    idle(f);
    f.command([
      "git",
      "reflog",
      "expire",
      "--all",
      "--expire=never",
      "--expire-unreachable=never",
    ]);
    expect(line(gc(f, []))).toMatchObject({
      outcome: "refused",
      reason: expect.stringContaining("idle guard has not elapsed"),
    });
  }, 60_000);

  test("a recent checkout keeps a worktree with old files", () => {
    const f = setup();
    idle(f);
    f.command(["git", "switch", "--detach"], f.tree);
    f.command(["git", "switch", "topic"], f.tree);
    idle(f, { head: false });
    expect(line(gc(f, []))).toMatchObject({
      outcome: "refused",
      reason: expect.stringContaining("idle guard has not elapsed"),
    });
  }, 60_000);

  test("an empty HEAD reflog retains its observed write time as idle evidence", () => {
    const f = setup();
    idle(f);
    f.command(["git", "reflog", "expire", "--expire=all", "HEAD"], f.tree);
    expect(line(gc(f, []))).toMatchObject({
      outcome: "refused",
      reason: expect.stringContaining("HEAD reflog has no entries"),
    });
  }, 60_000);

  test("one the idle guard has not passed is kept", () => {
    const f = setup();
    const kept = line(gc(f, ["--collect"]));
    expect(kept.outcome).toBe("refused");
    expect(kept.reason).toContain("idle guard has not elapsed");
    expect(existsSync(f.tree)).toBe(true);
  }, 60_000);
});
