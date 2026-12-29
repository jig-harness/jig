// Scope: the publisher's own copy of a repository when git cannot work on it: a
// full disk is waited out whatever git says of it, a broken copy is repaired,
// and only a refusal of the work itself ends the work at once.
import { strict as assert } from "node:assert";
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { requireUnshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";
import {
  DiskRefused,
  diskRefusal,
} from "../../packages/dispatcher/src/disk-refusal.ts";
import { takeTurns } from "../../packages/dispatcher/src/turns.ts";
import {
  askDisk,
  CopyDamaged,
  CopyFailed,
  hasSoundObjects,
  sharedCopy,
  shownBy,
  withRepairs,
} from "../../packages/dispatcher/src/publisher/copy.ts";
import { gitRepository } from "../../packages/dispatcher/src/publisher/git.ts";
import {
  person,
  Unanswered,
} from "../../packages/dispatcher/src/publisher/problem.ts";
import { repositoryDirectory } from "../../packages/dispatcher/src/publisher/publications.ts";
import type { Tried } from "./publisher-copy-inside.ts";
import {
  BRANCH,
  publisherScratch,
  type PublisherScratch,
  REPO,
  TOKEN,
} from "./publisher-fixture.ts";

const KB = 1_024;
const FILES = 3_000;
const trusting = { settings: { approval: false } };
const published = { state: "published", pullRequest: 41 } as const;

const root = mkdtempSync(join(tmpdir(), "jig-publisher-copy-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Run a program with a file system of its own at `place`, which goes with it. */
function onSmallDisk(
  place: string,
  bytes: number,
  command: readonly string[],
  ...more: readonly string[]
) {
  const { exitCode, stdout, stderr } = Bun.spawnSync(
    [
      ...["bwrap", "--dev-bind", "/", "/"],
      ...["--size", String(bytes), "--tmpfs", place, ...more, ...command],
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  return { exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
}

function hasSmallDisks(): boolean {
  if (!Bun.which("bwrap")) return false;
  const place = join(root, "probe");
  mkdirSync(place);
  return onSmallDisk(place, 1 << 20, ["true"]).exitCode === 0;
}
const canFill = hasSmallDisks();
const onlyWith = canFill
  ? "a really full disk"
  : "a really full disk (NOT RUN: bubblewrap can make no file system here)";

/** A repository whose index alone is larger than the room that is left. */
function largeRepository() {
  const remote = join(root, "large");
  const bare = join(remote, "o/r.git");
  mkdirSync(bare, { recursive: true });
  const run = (args: readonly string[], input = "") => {
    const { exitCode, stdout, stderr } = Bun.spawnSync(["git", ...args], {
      cwd: bare,
      stdin: Buffer.from(input),
      env: {
        PATH: process.env.PATH ?? "",
        HOME: root,
        GIT_CONFIG_NOSYSTEM: "1",
      },
    });
    assert.equal(exitCode, 0, stderr.toString());
    return stdout.toString().trim();
  };
  run(["init", "--quiet", "--bare", "--initial-branch=main"]);
  const files = Array.from({ length: FILES }, (_, at) => {
    const text = `${at}\n`;
    return `M 100644 inline packages/part-${at % 50}/src/some-file-name-${at}.ts\ndata ${text.length}\n${text}`;
  });
  run(
    ["fast-import", "--quiet"],
    `commit refs/heads/main\ncommitter Owner <owner@example.test> 1 +0000\ndata 4\nbase\n${files.join("\n")}\n`,
  );
  return { remote, baseSha: run(["rev-parse", "main"]) };
}

function fullDisk(isKnown: boolean, room: readonly number[]): Tried[] {
  const place = join(root, `disk-${isKnown ? "known" : "new"}`);
  mkdirSync(place);
  const { remote, baseSha } = largeRepository();
  const { exitCode, stdout, stderr } = onSmallDisk(place, 24 << 20, [
    process.execPath,
    join(import.meta.dir, "publisher-copy-inside.ts"),
    ...[place, remote, baseSha, isKnown ? "known" : "new"],
    ...room.map(String),
  ]);
  assert.equal(exitCode, 0, stderr);
  rmSync(remote, { recursive: true });
  return JSON.parse(stdout) as Tried[];
}

describe.skipIf(!canFill)(onlyWith, () => {
  test.each([
    ["a new copy", false],
    ["a copy that is there", true],
  ])(
    "no amount of free room gives %s to a person",
    (_, isKnown) => {
      const steps = Array.from({ length: 12 }, (_, at) => at * 48 * KB);
      const room = [0, 8 * KB, 98 * KB, 258 * KB, ...steps];
      const tried = fullDisk(isKnown, room);
      expect(tried).toHaveLength(room.length);
      expect(
        tried.filter(
          ({ full, later }) =>
            !["waits", "done"].includes(full) || later !== "done",
        ),
      ).toEqual([]);
      expect(tried[0]?.full).toBe("waits");
    },
    60_000,
  );

  test("the disk says itself that it is short or read only", () => {
    const place = join(root, "asked");
    mkdirSync(place);
    const ask = [
      process.execPath,
      "-e",
      `import { askDisk } from ${JSON.stringify(join(import.meta.dir, "../../packages/dispatcher/src/publisher/copy.ts"))};
       console.log(await askDisk(${JSON.stringify(join(place, "not/there"))}));`,
    ];
    expect(onSmallDisk(place, 8 << 20, ask).stdout.trim()).toBe("ENOSPC");
    expect(
      onSmallDisk(place, 256 << 20, ask, "--remount-ro", place).stdout.trim(),
    ).toBe("EROFS");
    expect(onSmallDisk(place, 256 << 20, ask).stdout.trim()).toBe("undefined");
    // The state may lie on another disk behind a link.
    const link = join(root, "linked");
    symlinkSync(place, link);
    const linked = ask.map((part) => part.replace(`"${place}/`, `"${link}/`));
    expect(linked).not.toEqual(ask);
    expect(onSmallDisk(place, 8 << 20, linked).stdout.trim()).toBe("ENOSPC");
  });
});

/** Put a `git` before the real one that a test can make fail. It fails for as
 * long as its answers last. */
function failingGit(folder: string) {
  const git = requireUnshimmedGit();
  const bin = join(folder, "bin");
  const answers = join(folder, "answers");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh
if [ -s '${answers}' ]; then
  read -r command code words < '${answers}'
  case " $* " in *" $command "*)
    case " $* " in *" --check "*) ;; *)
      sed -i 1d '${answers}'
      printf '%s\\n' "$words" >&2
      exit "$code";;
    esac;;
  esac
fi
exec '${git}' "$@"
`,
    { mode: 0o755 },
  );
  const path = process.env.PATH ?? "";
  process.env.PATH = `${bin}${delimiter}${path}`;
  return {
    fail: (command: string, words: string, times = 1, code = 128) =>
      writeFileSync(answers, `${command} ${code} ${words}\n`.repeat(times)),
    left: () => readFileSync(answers, "utf8").split("\n").filter(Boolean),
    [Symbol.dispose]() {
      process.env.PATH = path;
    },
  };
}

const copyOf = (host: PublisherScratch) =>
  repositoryDirectory(join(host.state, "publisher"), REPO);

/** What git 2.53 really said on a full tmpfs, command by command. */
const SAID = [
  ["init", "error: could not set 'core.repositoryformatversion' to '0'"],
  [
    "read-tree",
    "fatal: sha1 file '/copy/index.lock' write error. Out of diskspace",
  ],
  [
    "apply",
    "fatal: sha1 file '/copy/index.lock' write error. Out of diskspace",
  ],
  [
    "write-tree",
    "fatal: sha1 file '/copy/index.lock' write error. Out of diskspace",
  ],
  [
    "commit-tree",
    "fatal: unable to write loose object file: No space left on device",
  ],
  [
    "fetch",
    "error: cannot update ref 'refs/jig/base': couldn't write '/copy/refs/jig/base.lock'",
  ],
] as const;

test.each(SAID)(
  "a short disk is waited for when git %s says: %s",
  async (command, words) => {
    await using host = publisherScratch();
    using git = failingGit(host.root);
    let refused: string | undefined = "ENOSPC";
    const copy = gitRepository(
      join(host.root, "copy"),
      REPO,
      host.settings(),
      () => TOKEN,
      async () => refused,
    );
    const { baseSha } = host.claim;
    const work = async () => {
      await copy.prepare("main", baseSha);
      return await copy.commit({
        baseSha,
        title: "Say two",
        seconds: 1,
        patch: Buffer.from(host.patch()),
      });
    };
    git.fail(command, words);
    await expect(work()).rejects.toThrow(DiskRefused);
    expect(git.left()).toEqual([]);
    refused = undefined;
    expect((await work()).files).toMatchObject([{ path: "README.md" }]);
  },
);

describe("the disk is well", () => {
  test.each(["init", "read-tree", "apply", "write-tree", "commit-tree"])(
    "room that came back before the question costs git %s one more try",
    async (command) => {
      await using host = publisherScratch();
      using git = failingGit(host.root);
      const pauses: number[] = [];
      let last = 0;
      host.onWait((_, nowMs) => {
        pauses.push(nowMs - last);
        last = nowMs;
      });
      git.fail(command, "fatal: unable to write new index file");
      const request = host.request(host.propose(host.patch()));
      expect(await host.start(trusting).publish(request)).toEqual(published);
      expect(pauses).toHaveLength(1);
    },
  );

  test("a broken copy that git cannot even make anew goes to a person", async () => {
    await using host = publisherScratch();
    using git = failingGit(host.root);
    // The first try and, for each repair, its own `init` and the next try's.
    git.fail("init", "fatal: cannot copy a template", 9);
    const request = host.request(host.propose(host.patch()));
    expect(await host.start(trusting).publish(request)).toMatchObject({
      state: "person",
    });
  });

  test("a copy that never works goes to a person after two repairs", async () => {
    await using host = publisherScratch();
    using git = failingGit(host.root);
    const times: number[] = [];
    host.onWait((_, nowMs) => times.push(nowMs - 1_800_000_000_000));
    git.fail("read-tree", "fatal: unable to write new index file", 9);
    const request = host.request(host.propose(host.patch()));
    expect(await host.start(trusting).publish(request)).toEqual({
      state: "person",
      reason:
        "This host's git command failed while preparing publication. This host's git could not read-tree (exit code 128)",
    });
    expect(git.left()).toHaveLength(6);
    expect(times).toEqual([5_000, 15_000]);
    expect(existsSync(join(host.files, "change.patch"))).toBe(true);
  });

  test("a patch that does not apply ends at once and repairs nothing", async () => {
    await using host = publisherScratch();
    const patch = host.patch().replace("-one", "-other");
    let waits = 0;
    host.onWait(() => (waits += 1));
    const publisher = host.start(trusting);
    expect(await publisher.publish(host.request(host.propose(patch)))).toEqual({
      state: "failed",
      reason: "The patch does not apply to the commit the attempt started from",
    });
    expect(waits).toBe(0);
    expect(sharedCopy(copyOf(host)).repairs).toBe(0);
  });

  /** Where git keeps an object that is a file of its own. */
  const objectAt = (host: PublisherScratch, name: string) => {
    const sha = host.remote.show("rev-parse", name);
    return join(copyOf(host), "objects", sha.slice(0, 2), sha.slice(2));
  };
  const emptied = (path: string) => {
    rmSync(path);
    writeFileSync(path, "");
  };

  test.each<[string, (host: PublisherScratch) => void]>([
    [
      "a dead lock on a ref",
      (host) => writeFileSync(join(copyOf(host), "refs/jig/base.lock"), ""),
    ],
    [
      "a dead lock on the configuration",
      (host) => writeFileSync(join(copyOf(host), "config.lock"), ""),
    ],
    [
      "half a configuration",
      (host) => writeFileSync(join(copyOf(host), "config"), "[core\n\trepo"),
    ],
    ["no HEAD", (host) => rmSync(join(copyOf(host), "HEAD"))],
    [
      "an empty ref",
      (host) => writeFileSync(join(copyOf(host), "refs/jig/base"), ""),
    ],
    ["an empty commit", (host) => emptied(objectAt(host, "main"))],
    ["an empty tree", (host) => emptied(objectAt(host, "main^{tree}"))],
    [
      "no file of the patch",
      (host) => rmSync(objectAt(host, "main:README.md")),
    ],
    [
      "another ref to a commit that is gone",
      (host) =>
        writeFileSync(
          join(copyOf(host), "refs/jig/pushed"),
          `${"1".repeat(40)}\n`,
        ),
    ],
    [
      "a file in its place",
      (host) => {
        rmSync(copyOf(host), { recursive: true });
        writeFileSync(copyOf(host), "");
      },
    ],
  ])(
    "a copy with %s is repaired and the result published once",
    async (_, damage) => {
      await using host = publisherScratch();
      const request = host.request(host.propose(host.patch()));
      const publisher = host.start(trusting);
      const copy = gitRepository(
        copyOf(host),
        REPO,
        host.settings(),
        () => TOKEN,
      );
      await copy.prepare("main", host.claim.baseSha);
      damage(host);
      expect(await publisher.publish(request)).toEqual(published);
      expect(host.remote.show("show", `${BRANCH}:README.md`)).toBe("two");
      expect(host.effects.handOvers).toEqual(["git.push", "forge.write"]);
    },
  );

  test("a repair keeps the commit of another result that waits for its owner", async () => {
    await using host = publisherScratch();
    const { baseSha } = host.claim;
    const copy = gitRepository(
      copyOf(host),
      REPO,
      host.settings(),
      () => TOKEN,
    );
    await copy.prepare("main", baseSha);
    const { sha } = await copy.commit({
      baseSha,
      title: "Say two",
      seconds: 1,
      patch: Buffer.from(host.patch()),
    });
    const failed = () =>
      new CopyFailed(
        person("git-command-failed"),
        sharedCopy(copyOf(host)).repairs,
      );
    expect(await copy.repair(failed(), false)).toBe(true);
    for (const _ of [1, 2]) {
      expect(await copy.repair(failed(), true)).toBe(true);
      await copy.prepare("main", baseSha);
    }
    expect(readdirSync(copyOf(host)).filter((n) => n === "kept")).toHaveLength(
      1,
    );
    await copy.requireCommit(sha, baseSha);
    const shown = Bun.spawnSync(["sh", "-c", shownBy(copyOf(host), sha)]);
    expect(shown.stdout.toString()).toContain("+two");
    expect(await copy.push(BRANCH, null, sha)).toEqual({ kind: "pushed" });
    expect(host.remote.show("rev-parse", BRANCH)).toBe(sha);
  });

  /** Change what is in a file that git wrote, and leave its size. */
  function spoil(path: string) {
    chmodSync(path, 0o600);
    const bytes = readFileSync(path);
    writeFileSync(path, bytes.fill(7, 12, bytes.length - 20));
  }
  const spoilObject = (name: string) => (host: PublisherScratch) =>
    spoil(objectAt(host, name));
  /** Damage the middle of a pack that holds all there is. */
  function spoilPack(host: PublisherScratch) {
    const { exitCode } = Bun.spawnSync(
      ["git", `--git-dir=${copyOf(host)}`, "repack", "-adq"],
      { env: { PATH: process.env.PATH ?? "", HOME: root } },
    );
    assert.equal(exitCode, 0);
    const packs = join(copyOf(host), "objects/pack");
    const pack = readdirSync(packs).find((name) => name.endsWith(".pack"));
    spoil(join(packs, pack ?? ""));
  }

  /** A copy that had its thorough repair before `damage` is done to it. */
  async function damagedAgain(
    host: PublisherScratch,
    damage: (host: PublisherScratch) => void,
    ask?: typeof askDisk,
  ) {
    const copy = gitRepository(
      copyOf(host),
      REPO,
      host.settings(),
      () => TOKEN,
      ask,
    );
    await copy.prepare("main", host.claim.baseSha);
    const { repairs } = sharedCopy(copyOf(host));
    await copy.repair(
      new CopyFailed(person("git-command-failed"), repairs),
      true,
    );
    await copy.prepare("main", host.claim.baseSha);
    damage(host);
    return copy;
  }

  /** Damage the tree, and let the branch move on without another one. Git 2.56
   * does not read the tree for a fetch that has nothing to load. */
  function spoilTree(host: PublisherScratch) {
    spoilObject("main^{tree}")(host);
    const { git } = host.remote;
    git("commit", "--quiet", "--allow-empty", "-m", "Change nothing");
    git("push", "--quiet", "origin", "main");
  }

  test.each([
    ["commit", spoilObject("main")],
    ["tree", spoilTree],
    ["pack", spoilPack],
  ])(
    "a copy whose %s is damaged after its thorough repair goes to a person",
    async (_, damage) => {
      await using host = publisherScratch();
      const request = host.request(host.propose(host.patch()));
      const copy = await damagedAgain(host, damage);
      let waits = 0;
      host.onWait(() => (waits += 1));
      expect(await host.start(trusting).publish(request)).toEqual({
        state: "person",
        reason: `This host's git command failed while preparing publication. This host's copy of ${REPO} is damaged, and repairs did not help. The patch is kept. Once no result of this repository waits for approval or is being published, delete ${copyOf(host)}. The next publication makes the copy anew.`,
      });
      // One for the first failed fetch, which is the forge's, and two repairs.
      expect(waits).toBe(3);
      expect(host.effects.handOvers).toEqual([]);
      expect(readFileSync(join(host.files, "change.patch"), "utf8")).toBe(
        host.patch(),
      );
      // What the person is told to do helps.
      rmSync(copyOf(host), { recursive: true });
      const { baseSha } = host.claim;
      await copy.prepare("main", baseSha);
      await copy.requireCommit(host.remote.show("rev-parse", "main"), baseSha);
    },
  );

  test.each([
    ["sound", () => undefined, "published"],
    ["damaged again", spoilObject("main"), "person"],
  ])(
    "a forge that is away is waited for when the copy is %s",
    async (_, damage, state) => {
      await using host = publisherScratch();
      const request = host.request(host.propose(host.patch()));
      await damagedAgain(host, damage);
      const forge = join(host.root, "remote");
      renameSync(forge, `${forge}-away`);
      let waits = 0;
      host.onWait(() => {
        waits += 1;
        if (waits === 12) renameSync(`${forge}-away`, forge);
      });
      expect(await host.start(trusting).publish(request)).toMatchObject({
        state,
      });
      // It ended only after the forge was back.
      expect(waits).toBeGreaterThanOrEqual(12);
    },
  );

  test("the check of an object doesn't hold its content in memory", async () => {
    const place = join(root, "big");
    const large = join(root, "large-file");
    writeFileSync(large, "");
    truncateSync(large, 512 << 20);
    const git = (...args: string[]) =>
      assert.equal(
        Bun.spawnSync(["git", ...args], {
          env: {
            PATH: process.env.PATH ?? "",
            HOME: root,
            GIT_DIR: place,
            GIT_CONFIG_COUNT: "2",
            GIT_CONFIG_KEY_0: "core.bigFileThreshold",
            GIT_CONFIG_VALUE_0: "1g",
            GIT_CONFIG_KEY_1: "core.compression",
            GIT_CONFIG_VALUE_1: "1",
          },
        }).exitCode,
        0,
      );
    git("init", "--quiet", "--bare", place);
    git("hash-object", "-w", large);
    const check = `import { hasSoundObjects } from ${JSON.stringify(join(import.meta.dir, "../../packages/dispatcher/src/publisher/copy.ts"))};
       console.log(await hasSoundObjects(${JSON.stringify(place)}, async () => false, AbortSignal.timeout(20_000)));`;
    // Linux counts the memory of the process that starts another as the other's
    // peak. This one has run many tests, so a small process starts the check.
    const { stdout } = Bun.spawnSync([
      process.execPath,
      "-e",
      `const { stdout, resourceUsage } = Bun.spawnSync([process.execPath, "-e", ${JSON.stringify(check)}]);
       console.log(JSON.stringify([stdout.toString().trim(), resourceUsage.maxRSS / (1 << 20)]));`,
    ]);
    const [sound, megabytes] = JSON.parse(stdout.toString()) as [
      string,
      number,
    ];
    expect(sound).toBe("true");
    expect(megabytes).toBeLessThan(400);
  }, 30_000);

  test("a check of the objects that is stopped says nothing", async () => {
    await using host = publisherScratch();
    await damagedAgain(host, spoilObject("main"));
    await expect(
      hasSoundObjects(copyOf(host), async () => true, AbortSignal.abort()),
    ).rejects.toThrow(Unanswered);
    expect(
      await hasSoundObjects(
        copyOf(host),
        async () => true,
        AbortSignal.timeout(20_000),
      ),
    ).toBe(false);
  });

  test("a short disk is waited for when the copy is damaged again", async () => {
    await using host = publisherScratch();
    let refused: string | undefined;
    const copy = await damagedAgain(
      host,
      spoilObject("main"),
      async () => refused,
    );
    refused = "ENOSPC";
    for (const _ of [1, 2, 3, 4])
      await expect(copy.prepare("main", host.claim.baseSha)).rejects.toThrow(
        DiskRefused,
      );
  });

  test("two results that find the same damage don't put each other off", async () => {
    await using host = publisherScratch();
    const { baseSha } = host.claim;
    const copy = gitRepository(
      copyOf(host),
      REPO,
      host.settings(),
      () => TOKEN,
    );
    await copy.prepare("main", baseSha);
    spoilObject("main")(host);
    // Each one's pause lasts until the other one pauses too, or is done.
    let release: () => void = () => undefined;
    const pause = async () => {
      release();
      const { promise, resolve } = Promise.withResolvers<void>();
      release = resolve;
      await promise;
    };
    let tries = 0;
    const result = () =>
      withRepairs(
        async () => {
          for (;;) {
            tries += 1;
            assert(tries < 40, "the two go round without end");
            try {
              return await copy.prepare("main", baseSha);
            } catch (error) {
              if (!(error instanceof Unanswered)) throw error;
            }
          }
        },
        (failed, thorough) => copy.repair(failed, thorough),
        pause,
      ).finally(() => release());
    const first = result();
    const second = Bun.sleep(1).then(result);
    await Promise.all([first, second]);
  });

  test("both results publish when the disk is short as the first thorough repair begins", async () => {
    await using host = publisherScratch();
    const { baseSha } = host.claim;
    const patch = Buffer.from(host.patch());
    let refused: string | undefined;
    const copy = gitRepository(
      copyOf(host),
      REPO,
      host.settings(),
      () => TOKEN,
      async () => refused,
    );
    await copy.prepare("main", baseSha);
    spoilObject("main")(host);
    const inTurn = takeTurns();
    let thoroughReady = 0;
    const bothThorough = Promise.withResolvers<void>();
    let thoroughHits = 0;
    let diskWaits = 0;

    const publish = async (issue: number) => {
      const branch = `jig/issue-${issue}-1`;
      for (let waited = 0; waited < 20; ) {
        try {
          return await withRepairs(
            async () => {
              for (let tries = 0; ; tries += 1) {
                assert(tries < 40, "result went round without end");
                try {
                  await inTurn(REPO, () => copy.prepare("main", baseSha));
                  break;
                } catch (error) {
                  if (!(error instanceof Unanswered)) throw error;
                }
              }
              const commit = await copy.commit({
                baseSha,
                title: `Say two #${issue}`,
                seconds: issue,
                patch,
              });
              await copy.requireCommit(commit.sha, baseSha);
              return await copy.push(branch, null, commit.sha);
            },
            async (failed, thorough) => {
              if (thorough && thoroughReady < 2) {
                thoroughReady += 1;
                if (thoroughReady === 2) bothThorough.resolve();
                await bothThorough.promise;
              }
              return await inTurn(REPO, async () => {
                if (thorough && thoroughHits === 0) {
                  thoroughHits += 1;
                  refused = "ENOSPC";
                }
                try {
                  return await copy.repair(failed, thorough);
                } finally {
                  refused = undefined;
                }
              });
            },
            async () => {
              await Bun.sleep(1);
            },
          );
        } catch (error) {
          if (!diskRefusal(error)) throw error;
          waited += 1;
          diskWaits += 1;
          await Bun.sleep(1);
        }
      }
      throw new Error("disk wait did not end");
    };

    const outcomes = await Promise.all([publish(7), publish(8)]);
    expect(diskWaits).toBe(1);
    expect(outcomes).toEqual([{ kind: "pushed" }, { kind: "pushed" }]);
    expect(host.remote.show("show", "jig/issue-7-1:README.md")).toBe("two");
    expect(host.remote.show("show", "jig/issue-8-1:README.md")).toBe("two");
  });

  test("a failed repair never stands in for a made one, and repeated failures still end", async () => {
    const asked = { thorough: true, isDamaged: true };
    const refusedCopy = sharedCopy(join(root, "refused-repair"));
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const failedThorough = refusedCopy.repair(
      0,
      async () => {
        started.resolve();
        await release.promise;
        throw new DiskRefused("ENOSPC", "full");
      },
      asked,
    );
    await started.promise;
    // While a repair runs, its count has not advanced yet.
    expect(refusedCopy.repairs).toBe(0);
    let thoroughRan = 0;
    let lightRan = 0;
    const second = refusedCopy.repair(
      0,
      async () => {
        thoroughRan += 1;
      },
      asked,
    );
    const third = refusedCopy.repair(0, async () => {
      lightRan += 1;
    });
    release.resolve();
    await expect(failedThorough).rejects.toThrow(DiskRefused);
    expect(await second).toBe(true);
    expect(await third).toBe(false);
    expect(thoroughRan).toBe(1);
    expect(lightRan).toBe(0);

    const failedLightCopy = sharedCopy(join(root, "failed-light-repair"));
    const lightStarted = Promise.withResolvers<void>();
    const lightRelease = Promise.withResolvers<void>();
    const failedLight = failedLightCopy.repair(0, async () => {
      lightStarted.resolve();
      await lightRelease.promise;
      throw new CopyFailed(person("git-command-failed"), 0);
    });
    await lightStarted.promise;
    expect(failedLightCopy.repairs).toBe(0);
    let nextLightRan = 0;
    const nextLight = failedLightCopy.repair(0, async () => {
      nextLightRan += 1;
    });
    lightRelease.resolve();
    await expect(failedLight).rejects.toThrow(CopyFailed);
    expect(await nextLight).toBe(true);
    expect(nextLightRan).toBe(1);
    expect(failedLightCopy.repairs).toBe(1);

    // After a repair fails for another reason than a full disk, waiting callers
    // still repair the copy instead of skipping on a repair that was not made.
    const transientCopy = sharedCopy(join(root, "transient-repair-failure"));
    let damaged = true;
    let thoroughAttempts = 0;
    let atThorough = 0;
    const allAtThorough = Promise.withResolvers<void>();
    const repairStarted = Promise.withResolvers<void>();
    const releaseRepair = Promise.withResolvers<void>();
    const transientResult = () =>
      withRepairs(
        () =>
          transientCopy.use(async () => {
            if (damaged)
              throw new CopyDamaged(REPO, "/copy", transientCopy.repairs);
            return "published";
          }),
        async (failed, thorough) => {
          if (thorough && atThorough < 3) {
            atThorough += 1;
            if (atThorough === 3) allAtThorough.resolve();
            await allAtThorough.promise;
          }
          return await transientCopy.repair(
            failed.repairs,
            async () => {
              if (!thorough) return;
              thoroughAttempts += 1;
              if (thoroughAttempts === 1) {
                repairStarted.resolve();
                await releaseRepair.promise;
                throw new CopyFailed(
                  person("git-command-failed"),
                  transientCopy.repairs,
                );
              }
              damaged = false;
            },
            { thorough, isDamaged: true },
          );
        },
        async () => {
          await Bun.sleep(1);
        },
      );
    const three = Promise.all([
      transientResult(),
      transientResult(),
      transientResult(),
    ]);
    await repairStarted.promise;
    // Third caller enters while the first thorough repair is running; release after.
    await Bun.sleep(5);
    releaseRepair.resolve();
    expect(await three).toEqual(["published", "published", "published"]);
    expect(thoroughAttempts).toBe(2);

    // When repairs always fail with CopyFailed, concurrent callers still end as a person.
    for (const kind of ["damaged", "failed"] as const) {
      const brokenCopy = sharedCopy(join(root, `always-broken-${kind}`));
      const runBroken = () =>
        withRepairs(
          async () => {
            if (kind === "damaged")
              throw new CopyDamaged(REPO, "/copy", brokenCopy.repairs);
            throw new CopyFailed(
              person("git-command-failed"),
              brokenCopy.repairs,
            );
          },
          (failed, thorough) =>
            brokenCopy.repair(
              failed.repairs,
              async () => {
                throw new CopyFailed(
                  person("git-command-failed"),
                  brokenCopy.repairs,
                );
              },
              { thorough, isDamaged: kind === "damaged" },
            ),
          async () => {
            await Bun.sleep(1);
          },
        );
      const settled = await Promise.allSettled([
        runBroken(),
        runBroken(),
        runBroken(),
      ]);
      expect(settled.every((item) => item.status === "rejected")).toBe(true);
    }
  });

  test("a damaged copy's failures count, whoever repairs it", async () => {
    let tries = 0;
    await expect(
      withRepairs(
        async () => {
          tries += 1;
          throw new CopyDamaged(REPO, "/copy", tries);
        },
        async () => false,
        async () => undefined,
      ),
    ).rejects.toThrow("is damaged, and repairs did not help");
    expect(tries).toBe(3);
    const copy = sharedCopy(join(root, "damaged"));
    const nothing = async () => undefined;
    const asked = { thorough: true, isDamaged: true };
    expect(await copy.repair(0, nothing)).toBe(true);
    expect(await copy.repair(0, nothing, asked)).toBe(true);
    expect(await copy.repair(0, nothing, asked)).toBe(false);
  });

  test("a repair that another caller made is not made again, and not counted", async () => {
    const seen: (readonly [number, boolean])[] = [];
    let tries = 0;
    const run = async () => {
      tries += 1;
      throw new CopyFailed(person("git-command-failed"), tries);
    };
    await expect(
      withRepairs(
        run,
        async ({ repairs }, thorough) => {
          seen.push([repairs, thorough]);
          return repairs !== 1;
        },
        async () => undefined,
      ),
    ).rejects.toThrow("git command failed");
    expect(seen).toEqual([
      [1, false],
      [2, false],
      [3, true],
    ]);
  });

  test("a repair waits for the commands that run, and holds up the next ones", async () => {
    const copy = sharedCopy(join(root, "gate"));
    const order: string[] = [];
    const first = Promise.withResolvers<void>();
    const running = copy.use(async () => {
      await first.promise;
      order.push("first");
    });
    const repair = copy.repair(0, async () => void order.push("repair"));
    const second = copy.use(async () => void order.push("second"));
    const late = copy.repair(0, async () => void order.push("again"));
    first.resolve();
    await Promise.all([running, repair, second]);
    expect(await late).toBe(false);
    expect(order).toEqual(["first", "repair", "second"]);
  });

  test("the question leaves nothing on the disk", async () => {
    const place = join(root, "well");
    mkdirSync(place);
    expect(await askDisk(join(place, "copy/of"))).toBeUndefined();
    expect(readdirSync(place)).toEqual([]);
  });
});
