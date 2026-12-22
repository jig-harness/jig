// Installed dependency directories in a prepared checkout, against a real git
// repository: a directory the installation names is accepted when it is a real
// directory that git ignores and the index names nothing below, with its
// links and files held inside the workspace; everything else that is ignored
// or untracked still refuses the order, and the handoff rechecks every entry.
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  test,
} from "bun:test";
import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { skipsOnWindows } from "../../../lib/test-helpers/windows-skip.ts";
import {
  type CheckoutVerified,
  verifyCheckout,
} from "../../../packages/harness/src/checkout.ts";
import { Dependencies } from "../../../packages/harness/src/dependencies.ts";
import { identityOf } from "../../../packages/harness/src/identity.ts";
import type { Order } from "../../../packages/harness/src/protocol.ts";
import { refuse } from "../../../packages/harness/src/refusal.ts";
import type { Snapshot } from "../../../packages/harness/src/snapshot.ts";
import { git } from "./git-fixture.ts";

const FORGES = ["forge.example"];
const BRANCH = "jig/feat-7";
const REPO = "acme/app";

let scratch: string;
let repository: string;
let outside: string;
let head: string;

beforeAll(() => {
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "jig-deps-")));
  repository = join(scratch, "work");
  outside = join(scratch, "outside");
  mkdirSync(outside);
  writeFileSync(join(outside, "secret.txt"), "not the workspace\n");
  git(scratch, ["init", "-q", repository]);
  git(repository, ["config", "user.email", "jig@example"]);
  git(repository, ["config", "user.name", "Jig"]);
  git(repository, ["checkout", "-q", "-b", BRANCH]);
  put(".gitignore", "node_modules/\n.venv/\ndist/\n");
  put("a.txt", "one\n");
  put("packages/x/package.json", "{}\n");
  put("packages/y/package.json", "{}\n");
  put("packages/x/node_modules/tracked.js", "tracked\n");
  symlinkSync("/etc", join(repository, "to-etc"));
  symlinkSync(bytes("odd/", [0xff]), join(repository, "to-odd"));
  git(repository, ["add", "-f", "."]);
  git(repository, ["commit", "-q", "-m", "base"]);
  head = git(repository, ["rev-parse", "HEAD"]);
  git(repository, [
    "remote",
    "add",
    "origin",
    `https://${FORGES[0]}/${REPO}.git`,
  ]);
  mkdirSync(join(repository, ".git", "info"), { recursive: true });
  writeFileSync(join(repository, ".git", "info", "exclude"), "viaexclude/\n");
});

afterEach(() => git(repository, ["clean", "-fdxq"]));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

/** Writes a file below the repository, making its directories. */
function put(path: string, text = "x\n"): void {
  const at = join(repository, path);
  mkdirSync(dirname(at), { recursive: true });
  writeFileSync(at, text);
}

/** A name or path in raw bytes, for entries whose names are not valid UTF-8. */
const bytes = (...parts: (string | number[])[]): Buffer =>
  Buffer.concat(
    parts.map((part) =>
      typeof part === "string" ? Buffer.from(part) : Buffer.from(part),
    ),
  );

/** Makes a symbolic link at `path` below the repository. */
function link(target: string, path: string): void {
  const at = join(repository, path);
  mkdirSync(dirname(at), { recursive: true });
  symlinkSync(target, at);
}

const order = (): Order =>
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
      baseSha: head,
      snapshot: {},
      execution: {},
    },
  }) as unknown as Order;

const snapshot = (): Snapshot =>
  ({ pr: { baseSha: head, headSha: head } }) as unknown as Snapshot;

const verify = (
  dirs: readonly string[] = ["node_modules"],
  checkpoint?: Parameters<typeof verifyCheckout>[4],
) =>
  verifyCheckout(
    repository,
    order(),
    snapshot(),
    { forges: FORGES, dependencyDirs: dirs },
    checkpoint,
  );

/** Why the checkout is refused, or `undefined` when it is verified. */
async function reasonOf(dirs?: readonly string[]): Promise<string | undefined> {
  const found = await verify(dirs);
  return "reason" in found ? found.reason : undefined;
}

/** The verified checkout, or the test fails with the reason it was refused. */
async function accepted(dirs?: readonly string[]): Promise<CheckoutVerified> {
  const found = await verify(dirs);
  if ("ok" in found && found.ok) return found.value;
  throw new Error(`refused: ${"reason" in found ? found.reason : "stopped"}`);
}

/** The reason the handoff gives for a checkout that changed since it was verified. */
const confirmReason = (checked: CheckoutVerified): string | undefined => {
  const drift = checked.confirm();
  return drift !== undefined && "reason" in drift ? drift.reason : undefined;
};

describe.skipIf(
  skipsOnWindows("file-system", "the rules read POSIX links and hard links"),
)("installed dependency directories", () => {
  describe("are accepted", () => {
    test("at the root, scoped and with its own links", async () => {
      put("node_modules/left/index.js");
      put("node_modules/@scope/pkg/cli.js");
      link("../@scope/pkg/cli.js", "node_modules/.bin/pkg");
      link("../packages/x", "node_modules/workspace-x");
      link("../missing/cli.js", "node_modules/.bin/unbuilt");
      link("pkg", "node_modules/.bin/again");
      link(join(repository, "a.txt"), "node_modules/absolute");
      expect(await reasonOf()).toBeUndefined();
    });

    test("at any depth, where the index names nothing below", async () => {
      put("packages/y/node_modules/dep/index.js");
      put("node_modules/top/index.js");
      expect(await reasonOf()).toBeUndefined();
    });

    test("when only the repository's info/exclude ignores the directory", async () => {
      put("viaexclude/dep/index.js");
      expect(await reasonOf(["viaexclude"])).toBeUndefined();
    });

    test("with more than one name", async () => {
      put("node_modules/left/index.js");
      put(".venv/lib/site.py");
      expect(await reasonOf(["node_modules", ".venv"])).toBeUndefined();
    });

    test("with a link that goes up and down again after another link", async () => {
      put("node_modules/deep/inner/file.js");
      link("deep/inner", "node_modules/lnk");
      link("lnk/../../..", "node_modules/climbs-to-the-root");
      expect(await reasonOf()).toBeUndefined();
    });

    test("with files linked only to each other, in this directory or another", async () => {
      put("node_modules/a.js");
      linkSync(
        join(repository, "node_modules/a.js"),
        join(repository, "node_modules/b.js"),
      );
      put("packages/y/node_modules/c.js");
      linkSync(
        join(repository, "packages/y/node_modules/c.js"),
        join(repository, "node_modules/d.js"),
      );
      expect(await reasonOf()).toBeUndefined();
    });

    test("with a digest that holds still and changes with the contents", async () => {
      put("node_modules/left/index.js", "one\n");
      const first = await accepted();
      const again = await accepted();
      expect(again.dependencies).toBe(first.dependencies);
      writeFileSync(join(repository, "node_modules/left/index.js"), "two\n");
      expect((await accepted()).dependencies).not.toBe(first.dependencies);
    });

    test("with a link whose way runs through a place that does not exist", async () => {
      // `gone/..` cannot be walked, so the link behind it is never reached.
      put("node_modules/real/file.js");
      link("gone/../../to-etc/hostname", "node_modules/dead-end");
      expect(await reasonOf()).toBeUndefined();
    });

    test("with a digest that covers the directory itself", async () => {
      mkdirSync(join(repository, "node_modules"));
      const first = await accepted();
      chmodSync(join(repository, "node_modules"), 0o700);
      const moved = await accepted();
      expect(moved.dependencies).not.toBe(first.dependencies);
      chmodSync(join(repository, "node_modules"), 0o755);
      rmSync(join(repository, "node_modules"), { recursive: true });
      expect((await accepted()).dependencies).not.toBe(moved.dependencies);
    });

    test("with a digest that sees another empty directory of the name", async () => {
      mkdirSync(join(repository, "node_modules"));
      const first = await accepted();
      mkdirSync(join(repository, "packages/y/node_modules"));
      expect((await accepted()).dependencies).not.toBe(first.dependencies);
    });

    test("with a different digest when a file is added", async () => {
      put("node_modules/left/index.js");
      const first = await accepted();
      put("node_modules/left/more.js");
      expect((await accepted()).dependencies).not.toBe(first.dependencies);
    });
  });

  describe("do not make anything else acceptable", () => {
    test("a directory the installation does not name", async () => {
      put("node_modules/left/index.js");
      expect(await reasonOf([])).toContain(
        "has a file ignored by git at node_modules/left/index.js",
      );
    });

    test("an ignored file outside every dependency directory", async () => {
      put("dist/out.js");
      expect(await reasonOf()).toContain("ignored by git at dist/out.js");
    });

    test("an ignored file at the top of the workspace", async () => {
      put("viaexclude/x.js");
      expect(await reasonOf()).toContain("ignored by git at viaexclude/x.js");
    });

    test("an untracked file that git does not ignore", async () => {
      put("notes.txt");
      expect(await reasonOf()).toContain("untracked file notes.txt");
    });

    test("a named directory that git does not ignore is walked as ever", async () => {
      put("vendor/x.js");
      expect(await reasonOf(["vendor"])).toContain(
        "untracked file vendor/x.js",
      );
    });

    test("a named directory that holds tracked files is walked as ever", async () => {
      expect(await reasonOf()).toBeUndefined();
      put("packages/x/node_modules/extra.js");
      expect(await reasonOf()).toContain(
        "ignored by git at packages/x/node_modules/extra.js",
      );
    });
  });

  describe("are refused", () => {
    test("when the directory is a link", async () => {
      link(outside, "node_modules");
      expect(await reasonOf()).toContain(
        "a dependency directory must be a real directory of the workspace, not a link",
      );
    });

    test.each([
      ["a relative link outside", "../../outside/secret.txt"],
      ["an absolute link outside", "/etc/hostname"],
      ["a link to the repository's git files", "../.git/config"],
      ["a link to the git files spelled in capitals", "../.GIT/config"],
      ["a link that climbs out after another link", "lnk/../x"],
    ])("with %s", async (_name, target) => {
      put("node_modules/real/file.js");
      link("..", "node_modules/lnk");
      link(target, "node_modules/bad");
      expect(await reasonOf()).toMatch(
        /leads outside the workspace|leads into \.git/,
      );
    });

    test("with a link that reaches outside through a chain", async () => {
      put("node_modules/real/file.js");
      link("b", "node_modules/a");
      link(outside, "node_modules/b");
      expect(await reasonOf()).toContain("leads outside the workspace");
    });

    test("with a link that cannot be followed, naming the code and the place", async () => {
      put("node_modules/real/file.js");
      const long = "a".repeat(300);
      link(long, "node_modules/long");
      const reason = await reasonOf();
      expect(reason).toContain("cannot follow the link node_modules/long");
      expect(reason).toContain("(ENAMETOOLONG reading node_modules/aaaa");
    });

    test("with a link beside a name that is not valid UTF-8", async () => {
      // The raw name would decode like its twin and hide beside it.
      put("node_modules/\uFFFD/x.js");
      symlinkSync("/etc", bytes(repository, "/node_modules/", [0xff]));
      const reason = await reasonOf();
      expect(reason).toContain(
        "a name in node_modules that is not valid UTF-8",
      );
    });

    test("with a link whose target is not valid UTF-8", async () => {
      put("node_modules/real/file.js");
      symlinkSync(bytes("real/", [0xff]), join(repository, "node_modules/odd"));
      expect(await reasonOf()).toContain(
        "cannot read the link node_modules/odd (a target that is not valid UTF-8)",
      );
    });

    test.skipIf(process.getuid?.() === 0)(
      "with a directory that cannot be listed, naming it and the code",
      async () => {
        put("node_modules/locked/x.js");
        const locked = join(repository, "node_modules/locked");
        chmodSync(locked, 0o000);
        try {
          expect(await reasonOf()).toContain(
            "cannot read node_modules/locked (EACCES)",
          );
        } finally {
          chmodSync(locked, 0o755);
        }
      },
    );

    test("with links that loop", async () => {
      put("node_modules/real/file.js");
      link("b", "node_modules/a");
      link("a", "node_modules/b");
      expect(await reasonOf()).toContain("which loops");
    });

    test("with a file hard-linked to a place outside the dependency directories", async () => {
      put("node_modules/real/file.js");
      linkSync(
        join(outside, "secret.txt"),
        join(repository, "node_modules/shared.js"),
      );
      expect(await reasonOf()).toContain("prepare the worktree with copies");
    });

    test("with a file hard-linked to a tracked file", async () => {
      mkdirSync(join(repository, "node_modules"));
      linkSync(
        join(repository, "a.txt"),
        join(repository, "node_modules/a.js"),
      );
      expect(await reasonOf()).toContain("shares the file a.txt");
    });

    test("with a tracked file hard-linked to a place outside", async () => {
      const other = join(outside, "a.txt");
      linkSync(join(repository, "a.txt"), other);
      try {
        expect(await reasonOf()).toContain("shares the file a.txt");
      } finally {
        unlinkSync(other);
      }
    });

    test("with a FIFO", async () => {
      put("node_modules/real/file.js");
      expectSpawnExit(
        Bun.spawnSync(["mkfifo", join(repository, "node_modules/pipe")], {
          stdout: "pipe",
          stderr: "pipe",
        }),
        0,
        "mkfifo",
      );
      expect(await reasonOf()).toContain(
        "node_modules/pipe, which is neither a file, a directory nor a link",
      );
    });
  });

  describe("are held to the handoff", () => {
    const file = () => join(repository, "node_modules/left/index.js");

    test("a changed file is refused", async () => {
      put("node_modules/left/index.js", "one\n");
      const checked = await accepted();
      expect(confirmReason(checked)).toBeUndefined();
      writeFileSync(file(), "changed after the scan\n");
      expect(confirmReason(checked)).toContain(
        "node_modules/left/index.js changed since it was verified",
      );
    });

    test("an added file is refused", async () => {
      put("node_modules/left/index.js");
      const checked = await accepted();
      writeFileSync(join(repository, "node_modules/left/added.js"), "x\n");
      expect(confirmReason(checked)).toContain("since it was verified");
    });

    test("a removed file is refused", async () => {
      put("node_modules/left/index.js");
      put("node_modules/left/other.js");
      const checked = await accepted();
      unlinkSync(file());
      expect(confirmReason(checked)).toContain("since it was verified");
    });

    test("a retargeted link is refused", async () => {
      put("node_modules/left/index.js");
      link("left/index.js", "node_modules/to");
      const checked = await accepted();
      expect(confirmReason(checked)).toBeUndefined();
      unlinkSync(join(repository, "node_modules/to"));
      link("../a.txt", "node_modules/to");
      expect(confirmReason(checked)).toContain("since it was verified");
    });

    test("a tracked link whose target is not valid UTF-8 is unchanged until it is retargeted", async () => {
      const checked = await accepted();
      expect(confirmReason(checked)).toBeUndefined();
      const odd = join(repository, "to-odd");
      try {
        unlinkSync(odd);
        symlinkSync(bytes("odd/", [0xfe]), odd);
        expect(confirmReason(checked)).toContain("since it was verified");
      } finally {
        unlinkSync(odd);
        symlinkSync(bytes("odd/", [0xff]), odd);
      }
    });

    test("a name that is not valid UTF-8 added beside its twin is seen", async () => {
      put("node_modules/\uFFFD");
      const checked = await accepted();
      writeFileSync(bytes(repository, "/node_modules/", [0xff]), "hidden\n");
      expect(confirmReason(checked)).toContain("since it was verified");
    });

    test("a changed info/exclude is refused", async () => {
      put("viaexclude/dep/index.js");
      const checked = await accepted(["viaexclude"]);
      expect(confirmReason(checked)).toBeUndefined();
      const exclude = join(repository, ".git", "info", "exclude");
      const saved = readFileSync(exclude);
      try {
        writeFileSync(exclude, "other/\n");
        expect(confirmReason(checked)).toContain(
          "has changed the repository's info/exclude since it was verified",
        );
      } finally {
        writeFileSync(exclude, saved);
      }
      expect(confirmReason(checked)).toBeUndefined();
    });

    test("a removed info/exclude is refused", async () => {
      put("viaexclude/dep/index.js");
      const checked = await accepted(["viaexclude"]);
      expect(confirmReason(checked)).toBeUndefined();
      const exclude = join(repository, ".git", "info", "exclude");
      const saved = readFileSync(exclude);
      try {
        unlinkSync(exclude);
        expect(confirmReason(checked)).toContain(
          "has changed the repository's info/exclude since it was verified",
        );
      } finally {
        writeFileSync(exclude, saved);
      }
      expect(confirmReason(checked)).toBeUndefined();
    });

    test("a stop at the checkpoint ends the walk below a dependency directory", async () => {
      for (let n = 0; n < 40; n += 1) put(`node_modules/p${n}/index.js`);
      const stop = refuse("deadline-passed", "the order's deadline passed");
      let calls = 0;
      const found = await verify(["node_modules"], () =>
        ++calls > 30 ? stop : undefined,
      );
      expect(found).toBe(stop);
    });
  });
});

describe.skipIf(
  skipsOnWindows("file-system", "the rules read POSIX links and hard links"),
)("the dependency check on its own", () => {
  const ignored = { check: async () => ({ ok: true as const, ignored: true }) };

  /** A directory `node_modules` below a scratch workspace that holds one link, and its checks. */
  function dependenciesOver(
    workspace: string,
    ignore: ConstructorParameters<typeof Dependencies>[0]["ignore"],
  ): { run: () => ReturnType<Dependencies["accept"]> } {
    const base = join(scratch, "unit");
    const dir = join(base, "node_modules");
    rmSync(base, { recursive: true, force: true });
    mkdirSync(dir, { recursive: true });
    symlinkSync("../a.txt", join(dir, "ln"));
    const dependencies = new Dependencies({
      names: ["node_modules"],
      workspace,
      ignore,
      indexPaths: () => [],
      identities: new Map(),
      links: new Map(),
    });
    return {
      run: () =>
        dependencies.accept(
          "node_modules",
          dir,
          identityOf(lstatSync(dir, { bigint: true })),
        ),
    };
  }

  test("more entries than the scan may hold refuse the directory", async () => {
    const base = join(scratch, "many");
    const dir = join(base, "node_modules");
    mkdirSync(dir, { recursive: true });
    for (const name of ["a", "b", "c"]) writeFileSync(join(dir, name), "x\n");
    const within = (maxEntries: number) =>
      new Dependencies({
        names: ["node_modules"],
        workspace: base,
        ignore: ignored,
        indexPaths: () => [],
        identities: new Map(),
        links: new Map(),
        maxEntries,
      }).accept(
        "node_modules",
        dir,
        identityOf(lstatSync(dir, { bigint: true })),
      );
    expect(await within(3)).toEqual({ accepted: true });
    expect((await within(2)).problem).toBe(
      "has more than 2 entries below its dependency directories",
    );
  });

  test("an ignore file that cannot be read refuses the directory with its reason", async () => {
    const { run } = dependenciesOver(repository, {
      check: async () => ({
        ok: false as const,
        problem: "cannot read the rules",
      }),
    });
    expect(await run()).toEqual({
      accepted: false,
      problem: "cannot read the rules",
    });
  });

  test("a workspace that cannot be resolved refuses a link with the code", async () => {
    const { run } = dependenciesOver(
      join(scratch, "no-such-workspace"),
      ignored,
    );
    const placed = await run();
    expect(placed.problem).toBe("cannot read the workspace (ENOENT)");
  });

  test("the same link is accepted when the workspace resolves", async () => {
    const { run } = dependenciesOver(join(scratch, "unit"), ignored);
    expect((await run()).accepted).toBe(true);
  });
});
