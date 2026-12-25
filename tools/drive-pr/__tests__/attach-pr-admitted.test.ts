/**
 * From `jig run`'s admission to the drive's first worktree: placement, the
 * attach and `drive.ts` hold both the pull request's head and the tree to the
 * commit the launch proof names, and refuse as `authority-unverified` before
 * a tree is created or moved, a pass starts or anything is pushed. Once the
 * launch's drive has begun, the head moves with the drive's own pushes.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  type Proof,
  provenTargets,
  writtenProof,
} from "../../../packages/harness/src/local/admission.ts";
import {
  admittedHead,
  LAUNCH_PROOF,
} from "../../../packages/harness/src/local/launch-proof.ts";
import {
  Estate,
  records,
  UNMANAGED,
} from "../../packages/harness/github-estate.ts";
import { arm } from "../../../packages/harness/src/skills/drive-pr/lib/arm.ts";
import {
  branchOf,
  type Clone,
  driveState,
  makeClone,
  type Ran,
} from "./attach-pr-fixtures.ts";

const clones: Clone[] = [];
afterAll(() => {
  for (const c of clones) rmSync(c.root, { recursive: true, force: true });
});

const proofOf = (...heads: { pull: number; commit: string }[]): Proof => ({
  id: 1001,
  ownerId: 9001,
  owner: "example",
  name: "app",
  defaultBranch: "main",
  isOrganization: false,
  registry: "none",
  heads: heads.map((head) => ({
    ...head,
    repository: "github.com/example/app",
  })),
});

/** Starts a local run in the clone's environment that admitted PR 42 at `commit`. */
function launch(c: Clone, commit: string): void {
  c.env[LAUNCH_PROOF] = writtenProof([proofOf({ pull: 42, commit })]);
}

/** A clone in a local run admitted at PR 42's head. */
function admittedClone(): Clone {
  const c = makeClone();
  clones.push(c);
  launch(c, c.head);
  return c;
}

/** Pushes a commit to the pull request's branch from another tree, which is then removed. */
function pushElsewhere(c: Clone): string {
  const pusher = c.tree("pusher");
  c.git(pusher, "fetch", "-q", "origin", "feature");
  c.git(pusher, "checkout", "-q", "--detach", "FETCH_HEAD");
  const commit = c.commit(pusher, "pushed.txt");
  c.git(pusher, "push", "-q", "origin", "HEAD:feature");
  c.git(c.primary, "worktree", "remove", "--force", pusher);
  return commit;
}

const passed = (c: Clone): string => join(c.root, "pass-ran");

/** `drive.ts 42` in `tree`; its pass leaves a file and names PR 42. */
const drive = (c: Clone, tree: string): Ran =>
  c.script(
    tree,
    "drive.ts",
    ...["42", "--", process.execPath, "-e"],
    `require("node:fs").writeFileSync(${JSON.stringify(passed(c))}, "")`,
    "42",
  );

function expectRefused(ran: Ran, what: string): void {
  expectSpawnExit(ran, 2, what);
  expect(ran.stderr).toContain("authority-unverified");
}

/** The drive did not begin: no pass ran and the remote's branch is still at `head`. */
function expectNotBegun(c: Clone, tree: string, head: string): void {
  expect(existsSync(passed(c))).toBe(false);
  expect(c.git(c.remote, "rev-parse", "refs/heads/feature")).toBe(head);
  expect(driveState(c, tree).admittedLaunch).toBeUndefined();
}

describe("a pull request head pushed since the admission", () => {
  test("is refused at placement before a tree is created", () => {
    const c = admittedClone();
    const roots = join(c.root, "trees");
    c.env.JIG__GC__WORKTREE_ROOTS = `[${roots}]`;
    const moved = pushElsewhere(c);
    expectRefused(c.attach(c.primary, "42", "--place"), "attach --place");
    expect(existsSync(roots) ? readdirSync(roots) : []).toEqual([]);
    expectNotBegun(c, c.primary, moved);
  });

  test("is refused at the attach and at the drive, leaving the tree where it was", () => {
    const c = admittedClone();
    const tree = c.tree("wt1");
    const before = c.git(tree, "rev-parse", "HEAD");
    const moved = pushElsewhere(c);
    expectRefused(c.attach(tree, "42"), "attach");
    expectRefused(drive(c, tree), "drive.ts");
    expect(c.git(tree, "rev-parse", "HEAD")).toBe(before);
    expectNotBegun(c, tree, moved);
  });

  test("is refused by the drive although the placement before it was admitted", () => {
    const c = admittedClone();
    const tree = c.tree("wt1");
    expectSpawnExit(c.attach(tree, "42", "--place"), 0, "attach --place");
    const moved = pushElsewhere(c);
    expectRefused(drive(c, tree), "drive.ts");
    expect(c.git(tree, "rev-parse", "HEAD")).toBe(c.head);
    expectNotBegun(c, tree, moved);
  });

  test("is refused with DRIVE_PR_ATTACH=off although the tree is still at the admitted commit", () => {
    const c = admittedClone();
    const tree = c.tree("wt1");
    c.git(tree, "checkout", "-q", "--detach", c.head);
    c.env.DRIVE_PR_ATTACH = "off";
    const moved = pushElsewhere(c);
    const r = drive(c, tree);
    expectRefused(r, "drive.ts");
    expect(r.stderr).toContain(moved.slice(0, 12));
    expectNotBegun(c, tree, moved);
  });

  test("is refused from the proof the admission itself wrote", async () => {
    const estate = new Estate();
    estate.registry(await records(UNMANAGED));
    const proof = await provenTargets(
      [{ host: "github.com", owner: "acme", name: "app", pull: 42 }],
      () => ({
        ok: true,
        value: { github: estate.github(), stated: estate.stated() },
      }),
    );
    if (!proof.ok) throw new Error(proof.reason);
    const c = admittedClone();
    c.env[LAUNCH_PROOF] = writtenProof(proof.value);
    const tree = c.tree("wt1");
    expectRefused(drive(c, tree), "drive.ts");
    expectNotBegun(c, tree, c.head);
  });
});

describe("a worktree that is not the admitted commit", () => {
  test("is refused with commits of its own on top", () => {
    const c = admittedClone();
    const tree = c.tree("wt1");
    c.git(tree, "switch", "-q", "feature");
    c.commit(tree, "own.txt");
    expectRefused(drive(c, tree), "drive.ts");
    expectNotBegun(c, tree, c.head);
  });

  test("is refused with a configuration file of its own, and not for another edit", () => {
    const c = admittedClone();
    const tree = c.tree("wt1");
    c.git(tree, "switch", "-q", "feature");
    writeFileSync(join(tree, "feature.txt"), "edited\n");
    expectSpawnExit(c.attach(tree, "42"), 0, "attach over an edit");
    mkdirSync(join(tree, ".config"), { recursive: true });
    writeFileSync(join(tree, ".config", "jig.yaml"), "{}\n");
    const r = drive(c, tree);
    expectRefused(r, "drive.ts");
    expect(r.stderr).toContain(".config/jig.yaml");
    expectNotBegun(c, tree, c.head);
  });

  /** A clone in a local run admitted at a head that carries `text` as its configuration, and a tree there. */
  function configuredClone(text: string): {
    c: Clone;
    tree: string;
    file: string;
    head: string;
  } {
    const c = admittedClone();
    const tree = c.tree("wt1");
    c.git(tree, "switch", "-q", "feature");
    const file = join(tree, ".config", "jig.yaml");
    mkdirSync(join(tree, ".config"), { recursive: true });
    writeFileSync(file, text);
    c.git(tree, "add", "-A");
    c.git(tree, "commit", "-qm", "configure");
    c.git(tree, "push", "-q", "origin", "feature");
    const head = c.git(tree, "rev-parse", "HEAD");
    launch(c, head);
    return { c, tree, file, head };
  }

  for (const bit of ["--assume-unchanged", "--skip-worktree"])
    test(`is refused with a configuration file git status hides under ${bit}`, () => {
      const { c, tree, file, head } = configuredClone("{}\n");
      c.git(tree, "update-index", bit, ".config/jig.yaml");
      writeFileSync(file, "{ }\n");
      expect(c.git(tree, "status", "--porcelain")).toBe("");
      const r = drive(c, tree);
      expectRefused(r, "drive.ts");
      expect(r.stderr).toContain(".config/jig.yaml");
      expectNotBegun(c, tree, head);
      rmSync(file);
      expectRefused(drive(c, tree), "drive.ts without the file");
      expectNotBegun(c, tree, head);
      writeFileSync(file, "{}\n");
      expectSpawnExit(c.attach(tree, "42"), 0, "attach with the file restored");
    });

  test.skipIf(
    skipsOnWindows(
      "file-system",
      "creating a symbolic link needs Windows privileges",
    ),
  )(
    "is refused with a link to the same configuration that git status hides",
    () => {
      const { c, tree, file, head } = configuredClone("{}\n");
      c.git(tree, "update-index", "--skip-worktree", ".config/jig.yaml");
      const elsewhere = join(c.root, "elsewhere.yaml");
      writeFileSync(elsewhere, "{}\n");
      rmSync(file);
      symlinkSync(elsewhere, file);
      expect(c.git(tree, "status", "--porcelain")).toBe("");
      expectRefused(drive(c, tree), "drive.ts");
      expectNotBegun(c, tree, head);
    },
  );

  test("is admitted when only its checkout's line endings differ", () => {
    const { c, tree, file } = configuredClone("{}\n");
    c.git(tree, "config", "core.autocrlf", "true");
    rmSync(file);
    c.git(tree, "checkout", "-q", "--", ".config/jig.yaml");
    expect(readFileSync(file, "utf8")).toBe("{}\r\n");
    expectSpawnExit(c.attach(tree, "42"), 0, "attach");
  });

  test("is refused as it stands with DRIVE_PR_ATTACH=off", () => {
    const c = admittedClone();
    const tree = c.tree("wt1");
    c.env.DRIVE_PR_ATTACH = "off";
    expectRefused(drive(c, tree), "drive.ts");
    expectNotBegun(c, tree, c.head);
    c.git(tree, "checkout", "-q", "--detach", c.head);
    expect(drive(c, tree).stderr).not.toContain("authority-unverified");
    expect(driveState(c, tree).admittedLaunch).toBeString();
  });
});

describe("a launch whose drive began at the admitted commit", () => {
  test("arms again after the head moved, and a new launch is held to its own", () => {
    const c = admittedClone();
    const tree = c.tree("wt1");
    const first = drive(c, tree);
    expect(first.stderr).toContain("attach: PR #42 on 'feature'");
    expect(branchOf(c, tree)).toBe("feature");
    c.commit(tree, "round.txt");
    c.git(tree, "push", "-q", "origin", "feature");
    expectSpawnExit(c.attach(tree, "42", "--place"), 0, "attach --place again");
    expect(drive(c, tree).stderr).not.toContain("authority-unverified");
    launch(c, c.head);
    expectRefused(c.attach(tree, "42", "--place"), "attach in a new launch");
  });
});

describe("the launch proof an attach reads", () => {
  test("refuses when it cannot be read", () => {
    const c = admittedClone();
    c.env[LAUNCH_PROOF] = "{";
    expectRefused(c.attach(c.tree("wt1"), "42"), "attach");
  });

  test("holds no pull request it does not name", () => {
    const c = admittedClone();
    c.env[LAUNCH_PROOF] = writtenProof([
      proofOf({ pull: 41, commit: "a".repeat(40) }),
    ]);
    expectSpawnExit(c.attach(c.tree("wt1"), "42"), 0, "attach");
  });

  test("proves neither of two pull requests of one number at different commits", () => {
    const env = {
      [LAUNCH_PROOF]: writtenProof([
        proofOf({ pull: 42, commit: "a".repeat(40) }),
        proofOf({ pull: 42, commit: "b".repeat(40) }),
      ]),
    };
    expect(admittedHead(env, 42)).toMatchObject({
      ok: false,
      code: "authority-unverified",
    });
  });

  test("reaches the drive of a tab, whose shell inherits nothing", async () => {
    const written = writtenProof([
      proofOf({ pull: 42, commit: "a".repeat(40) }),
    ]);
    const armed = async (env: Record<string, string>): Promise<string> => {
      const commands: string[] = [];
      await arm(
        {
          request: { pr: "42", tree: "/work/tree", forward: [] },
          setting: { value: "tab", source: "do_item.arm_drive" },
          model: { model: "sonnet", source: "the default" },
          passArgs: { words: [], source: "the default" },
          env: { CLAUDECODE: "1", ORCA_CLI_COMMAND: "/opt/orca", ...env },
          platform: "linux",
        },
        {
          orca: (_program, args) => {
            commands.push(args[args.indexOf("--command") + 1] ?? "");
            return Promise.resolve({ code: 1, stdout: "{}", stderr: "" });
          },
          liveDrive: () => Promise.resolve(null),
          now: () => 0,
          sleep: () => Promise.resolve(),
          confirmMs: 0,
          pollMs: 1,
        },
      );
      return commands.join("\n");
    };
    expect(await armed({ [LAUNCH_PROOF]: written })).toContain(
      `'${LAUNCH_PROOF}=${written}'`,
    );
    expect(await armed({})).not.toContain(LAUNCH_PROOF);
  });
});
