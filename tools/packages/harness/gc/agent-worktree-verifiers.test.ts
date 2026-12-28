/**
 * Which verifiers the worktree verifier authorization accepts: protected
 * installation roots, link and permission checks, and checkouts it refuses.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { writeFakeProgram } from "../../../../lib/test-helpers/fake-program.ts";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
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
});
