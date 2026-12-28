// Scope: the host's publisher in a conflict round: one merge commit of exactly
// the two commits that the round was offered for, or nothing.
import { strict as assert } from "node:assert";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { requireUnshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";
import { gitRepository } from "../../packages/dispatcher/src/publisher/git.ts";
import { openPublications } from "../../packages/dispatcher/src/publisher/publications.ts";
import {
  BRANCH,
  Killed,
  type PublisherScratch,
  publisherScratch,
  REPO,
  TOKEN,
} from "./publisher-fixture.ts";

/** These hosts do not wait for their owner. */
const trusting = { settings: { approval: false } };
const published = { state: "published", pullRequest: 41 } as const;

const BOTH = { "README.md": "two and three\n", "NOTES.md": "new\n" };

test("a conflict round pushes one merge of both commits, and shows what it changed", async () => {
  await using host = publisherScratch();
  const { head, base, resolved, claim } = host.conflict();
  const patch = resolved({ ...BOTH, "NOTES.md": "newer\n" });
  let shown: { id: string; inspect: string } | undefined;
  host.onWait(() => {
    expect(host.remote.show("rev-parse", BRANCH)).toBe(head);
    const listed = host.cli("proposals");
    shown = JSON.parse(listed.stdout);
    expect(shown).toMatchObject({
      title: "Merge main into #41 (round 1)",
      body: "Changed one line",
      files: [
        { change: "M", path: "NOTES.md", merge: "outside" },
        { change: "M", path: "README.md", merge: "conflict" },
      ],
    });
    assert(shown);
    // What Git would have done by itself is not what a person has to look at.
    const { stdout } = Bun.spawnSync(["sh", "-c", shown.inspect]);
    expect(stdout.toString()).toContain("\n-new\n+newer\n");
    expect(stdout.toString()).toContain("+two and three");
    expectSpawnExit(host.cli("approve", shown.id), 0);
  });
  expect(
    await host.start().publish(host.request(host.propose(patch), claim)),
  ).toEqual(published);
  expect(host.remote.show("show", "-s", "--format=%P", BRANCH)).toBe(
    `${head} ${base}`,
  );
  expect(host.remote.show("show", `${BRANCH}:README.md`)).toBe("two and three");
  expect(host.effects.handOvers).toEqual(["git.push"]);
});

test("a dashboard conflict preview identifies edits outside the conflict", async () => {
  await using host = publisherScratch();
  const { head, base, resolved, claim } = host.conflict();
  const proposal = host.propose(
    resolved({ "README.md": "three\n", "NOTES.md": "newer\n" }),
  );
  const request = host.request(proposal, {
    ...claim,
    round: { ...claim.round, comparisonBaseSha: base },
  });
  host.onWait(() => host.stop.abort());
  const result = await host
    .start({
      settings: { dashboardApproval: true },
      dashboardDecision(prepared) {
        const { preview } = prepared;
        assert(preview);
        expectSpawnExit(host.cli("proposals"), 0);
        expect(preview.round?.conflict).toEqual({
          outside: ["NOTES.md"],
          files: [{ path: "README.md", side: "base" }],
        });
        expect(preview.round).toMatchObject({ headSha: head, baseSha: base });
        expect(preview).not.toHaveProperty("diff");
        return {
          kind: "work.publication.approved",
          v: 1,
          id: "approved",
          payload: {
            workId: prepared.workId,
            attempt: prepared.attempt,
            approvalId: prepared.id,
            digest: preview.digest,
            expiresAtMs: Number.MAX_SAFE_INTEGER,
          },
        };
      },
    })
    .publish(request);
  expect(result).toEqual(published);
  expect(host.remote.show("show", "-s", "--format=%P", BRANCH)).toBe(
    `${head} ${base}`,
  );
  expect(host.effects.handOvers).toEqual(["git.push"]);
});

test.each([
  ["changes beside it", { ...BOTH, "NOTES.md": "newer\n" }, 1, 0, undefined],
  ["keeps of one side", { ...BOTH, "README.md": "three\n" }, 0, 1, "base"],
  ["resolves as asked", BOTH, 0, 0, undefined],
])(
  "a merge tells what the agent %s",
  async (_name, files, outside, whole, side) => {
    await using host = publisherScratch();
    const { resolved, claim } = host.conflict();
    const request = host.request(host.propose(resolved(files)), claim);
    let shown: { path: string; side?: string }[] = [];
    host.onWait(() => {
      const listed = JSON.parse(host.cli("proposals").stdout);
      shown = listed.files;
      expectSpawnExit(host.cli("approve", listed.id), 0);
    });
    expect(await host.start().publish(request)).toEqual(published);
    expect(shown.find(({ path }) => path === "README.md")?.side).toBe(side);
    expect(host.remote.show("show", "-s", "--format=%b", BRANCH)).toBe(
      `Files changed that had no conflict: ${outside}\nFiles in conflict that are one side's version whole: ${whole}`,
    );
  },
);

const marked = (width: number) =>
  `${"<".repeat(width)} HEAD\ntwo\n${"=".repeat(width)}\nthree\n${">".repeat(width)} main\n`;
const MARKED = marked(7);
test.each([
  [{ ...BOTH, "README.md": MARKED }, "A conflict marker is left in README.md"],
  [
    { "README.md": "two and three\n" },
    "The resolution undoes what the base branch changed in NOTES.md",
  ],
])("a resolution %j is not published", async (files, reason) => {
  await using host = publisherScratch();
  const { head, resolved, claim } = host.conflict();
  const proposal = host.propose(resolved(files));
  expect(
    await host.start(trusting).publish(host.request(proposal, claim)),
  ).toEqual({ state: "failed", reason });
  expect(host.remote.show("rev-parse", BRANCH)).toBe(head);
  expect(host.effects.handOvers).toEqual([]);
});

test.each([
  ["that a side has on purpose is none left", MARKED, published],
  [
    "that is there once more than before is left",
    `${MARKED}${MARKED}`,
    {
      state: "failed",
      reason: "A conflict marker is left in SAMPLE.md",
    } as const,
  ],
])("a conflict marker %s", async (_name, sample, ended) => {
  await using host = publisherScratch();
  host.remote.commit("SAMPLE.md", MARKED);
  const { resolved, claim } = host.conflict();
  const patch = resolved({ ...BOTH, "SAMPLE.md": sample });
  expect(
    await host
      .start(trusting)
      .publish(host.request(host.propose(patch), claim)),
  ).toEqual(ended);
});

test("a conflict marker has the width that the repository gives it", async () => {
  await using host = publisherScratch();
  host.remote.commit(".gitattributes", "README.md conflict-marker-size=9\n");
  const { resolved, claim } = host.conflict();
  const patch = resolved({ ...BOTH, "README.md": marked(9) });
  expect(
    await host
      .start(trusting)
      .publish(host.request(host.propose(patch), claim)),
  ).toEqual({
    state: "failed",
    reason: "A conflict marker is left in README.md",
  });
});

test("every path of a conflict counts as in conflict", async () => {
  await using host = publisherScratch();
  const { git, commit } = host.remote;
  commit("old/a.md", "a\n");
  const { resolved, claim } = host.conflict({
    ours: () => {
      git("mv", "old", "new");
      git("commit", "--quiet", "-m", "Rename the directory");
    },
    theirs: () => void commit("old/b.md", "b\n"),
  });
  const patch = resolved({ "README.md": "two and three\n", "old/b.md": "b\n" });
  let files: unknown;
  host.onWait(() => {
    const shown = JSON.parse(host.cli("proposals").stdout);
    files = shown.files;
    expectSpawnExit(host.cli("approve", shown.id), 0);
  });
  expect(
    await host.start().publish(host.request(host.propose(patch), claim)),
  ).toEqual(published);
  // Git itself would move the new file along to the new directory.
  expect(files).toEqual([
    { change: "M", path: "README.md", merge: "conflict" },
    { change: "D", path: "new/b.md", merge: "conflict" },
    { change: "A", path: "old/b.md", merge: "conflict", side: "base" },
  ]);
});

test("a resolution may keep the branch exactly as it is", async () => {
  await using host = publisherScratch();
  const { head, base, resolved, claim } = host.conflict({
    theirs: () => undefined,
  });
  const patch = resolved({});
  expect(patch).toBe("");
  expect(
    await host
      .start(trusting)
      .publish(host.request(host.propose(patch), claim)),
  ).toEqual(published);
  expect(host.remote.show("show", "-s", "--format=%P", BRANCH)).toBe(
    `${head} ${base}`,
  );
});

test("an approved merge is pushed when the base only advanced", async () => {
  await using host = publisherScratch();
  const { head, base, resolved, claim } = host.conflict();
  const proposal = host.propose(resolved(BOTH));
  host.onWait((count) => {
    if (count > 1) return;
    host.remote.commit("LATER.md", "later\n");
    host.remote.git("push", "--quiet", "origin", "main");
    const { id } = JSON.parse(host.cli("proposals").stdout);
    expectSpawnExit(host.cli("approve", id), 0);
  });
  expect(await host.start().publish(host.request(proposal, claim))).toEqual(
    published,
  );
  // The merge commit keeps the base commit that the round was offered for.
  expect(host.remote.show("show", "-s", "--format=%P", BRANCH)).toBe(
    `${head} ${base}`,
  );
  expect(host.effects.handOvers).toEqual(["git.push"]);
});

/** Puts a `git` first on PATH that does this instead of its `command`. */
function gitThat(
  host: PublisherScratch,
  command: string,
  does: string,
): Disposable {
  const bin = join(host.state, "stand-in");
  mkdirSync(bin, { recursive: true });
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\ncase "$*" in ${command}) ${does} ;; esac\nexec ${requireUnshimmedGit()} "$@"\n`,
    { mode: 0o755 },
  );
  const before = process.env.PATH;
  process.env.PATH = `${bin}:${before}`;
  return {
    [Symbol.dispose]() {
      process.env.PATH = before;
    },
  };
}

test.each([
  ["the branch cannot be fetched", "*fetch*refs/jig/head/*", "exit 128"],
  ["the fetch is cut off", "*fetch*refs/jig/head/*", "kill -9 $$"],
  ["the merge is cut off", "*merge-tree*", "kill -9 $$"],
  ["the merge fails", "*merge-tree*", "exit 128"],
])(
  "a conflict round starts as ever when %s in the look before it",
  async (_, command, does) => {
    await using host = publisherScratch();
    const { claim } = host.conflict();
    using _git = gitThat(host, command, does);
    host.onWait(() => host.stop.abort());
    const refusal = await host.start().conflictRefusal(
      {
        claim: { ...host.claim, ...claim },
        signal: host.stop.signal,
      },
      false,
    );
    expect(host.stop.signal.aborted).toBe(false);
    expect(refusal).toBeUndefined();
  },
);

test("the limit of a conflict check ends the merge that it makes", async () => {
  await using host = publisherScratch();
  const { head, base } = host.conflict();
  const git = gitRepository(
    join(host.root, "limit.git"),
    REPO,
    host.settings(),
    () => TOKEN,
  );
  await git.prepare("main", base, "moved");
  using _git = gitThat(host, "*merge-tree*", "exec sleep 20");
  const startedAt = performance.now();
  await expect(
    git.hasConflict(BRANCH, head, base, AbortSignal.timeout(2_000)),
  ).rejects.toThrow("merge-tree did not finish");
  expect(performance.now() - startedAt).toBeLessThan(15_000);
}, 30_000);

test("a conflict check says that the branch moved when its cleanup is cut off", async () => {
  await using host = publisherScratch();
  const { head, base } = host.conflict();
  const git = gitRepository(
    join(host.root, "cleanup.git"),
    REPO,
    host.settings(),
    () => TOKEN,
  );
  await git.prepare("main", base, "moved");
  host.remote.git("checkout", "--quiet", BRANCH);
  host.remote.commit("THEIRS.md", "theirs\n");
  host.remote.git("push", "--quiet", "origin", BRANCH);
  using _git = gitThat(host, "*update-ref*refs/jig/head/*", "kill -9 $$");
  await expect(git.hasConflict(BRANCH, head, base)).rejects.toThrow(
    "The pull request's branch moved",
  );
});

test("a conflict check reads the exact base from a fresh publisher copy", async () => {
  await using host = publisherScratch();
  const { claim } = host.conflict();
  const publisher = host.start();
  expect(
    await publisher.conflictRefusal(
      { claim: { ...host.claim, ...claim }, signal: host.stop.signal },
      true,
    ),
  ).toBeUndefined();
});

test.each([
  [
    "the base is rewritten",
    ({ remote }: PublisherScratch) => {
      remote.git(
        "push",
        "--quiet",
        "--force",
        "origin",
        `${remote.baseSha}:refs/heads/main`,
      );
    },
    "The base branch no longer contains the round's recorded base commit",
  ],
  [
    "the branch moves",
    ({ remote }: PublisherScratch) => {
      remote.git("checkout", "--quiet", BRANCH);
      remote.commit("THEIRS.md", "theirs\n");
      remote.git("push", "--quiet", "origin", BRANCH);
    },
    "The pull request's branch moved while the round worked on it",
  ],
  [
    "the pull request goes to another branch",
    ({ forge, remote }: PublisherScratch) => {
      remote.git("push", "--quiet", "origin", "main:refs/heads/release");
      forge.pulls = forge.pulls.map((pull) => ({ ...pull, base: "release" }));
    },
    "The pull request was retargeted to a different base branch",
  ],
  [
    "its commit has another second parent",
    ({ state, remote }: PublisherScratch) => {
      const [found] = openPublications(join(state, "publisher")).waiting();
      const copy = new Bun.Glob("publisher/repositories/*").scanSync({
        cwd: state,
        onlyFiles: false,
      });
      for (const directory of copy)
        expectSpawnExit(
          Bun.spawnSync([
            ...["git", `--git-dir=${join(state, directory)}`, "replace"],
            ...["--graft", found?.prepared.commit ?? ""],
            ...[found?.prepared.baseSha ?? "", remote.baseSha],
          ]),
          0,
        );
    },
    "The commit does not merge the base branch into the pull request",
  ],
  [
    "the pull request gets a hold label",
    ({ forge }: PublisherScratch) => {
      forge.pulls = forge.pulls.map((pull) => ({
        ...pull,
        labels: [{ name: "jig:hold" }],
      }));
    },
    "The pull request carries the hold label jig:hold",
  ],
  [
    "the base makes one of its labels a hold label",
    ({ forge, remote }: PublisherScratch) => {
      forge.pulls = forge.pulls.map((pull) => ({
        ...pull,
        labels: [{ name: "frozen" }],
      }));
      remote.commit(".config/jig.yaml", "ci:\n  hold_label: frozen\n");
      remote.git("push", "--quiet", "origin", "main");
    },
    "The pull request carries the hold label frozen",
  ],
  [
    "the base replaces .config/jig.yaml with a symlink",
    ({ forge, remote }: PublisherScratch) => {
      forge.pulls = forge.pulls.map((pull) => ({
        ...pull,
        labels: [{ name: "frozen" }],
      }));
      const work = remote.git("rev-parse", "--show-toplevel").trim();
      mkdirSync(join(work, ".config"), { recursive: true });
      symlinkSync("../README.md", join(work, ".config/jig.yaml"));
      remote.git("add", ".config/jig.yaml");
      remote.git("commit", "--quiet", "-m", "symlink policy");
      remote.git("push", "--quiet", "origin", "main");
    },
    "The base branch's hold labels could not be read",
  ],
  [
    "the base replaces .config/jig.yaml with a submodule",
    ({ forge, remote }: PublisherScratch) => {
      forge.pulls = forge.pulls.map((pull) => ({
        ...pull,
        labels: [{ name: "frozen" }],
      }));
      const target = remote.show("rev-parse", "main");
      remote.git(
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${target},.config/jig.yaml`,
      );
      remote.git("commit", "--quiet", "-m", "submodule policy");
      remote.git("push", "--quiet", "origin", "main");
    },
    "The base branch's hold labels could not be read",
  ],
  [
    "the base replaces .config with a symlink",
    ({ forge, remote }: PublisherScratch) => {
      forge.pulls = forge.pulls.map((pull) => ({
        ...pull,
        labels: [{ name: "frozen" }],
      }));
      const work = remote.git("rev-parse", "--show-toplevel").trim();
      symlinkSync("README.md", join(work, ".config"));
      remote.git("add", ".config");
      remote.git("commit", "--quiet", "-m", "symlink config dir");
      remote.git("push", "--quiet", "origin", "main");
    },
    "The base branch's hold labels could not be read",
  ],
])("an approved merge is not pushed once %s", async (_name, change, reason) => {
  await using host = publisherScratch();
  const { resolved, claim } = host.conflict();
  const proposal = host.propose(resolved(BOTH));
  let before = "";
  host.onWait((count) => {
    if (count > 1) return;
    change(host);
    before = host.remote.show("rev-parse", BRANCH);
    const { id } = JSON.parse(host.cli("proposals").stdout);
    expectSpawnExit(host.cli("approve", id), 0);
  });
  expect(await host.start().publish(host.request(proposal, claim))).toEqual({
    state: "failed",
    reason,
  });
  expect(host.remote.show("rev-parse", BRANCH)).toBe(before);
});

test("readPublicationPolicy separates absent, regular, non-regular and unreadable policy", async () => {
  await using host = publisherScratch();
  const copy = gitRepository(
    join(host.root, "policy-read.git"),
    REPO,
    host.settings(),
    () => TOKEN,
  );
  const absent = host.remote.show("rev-parse", "main");
  const ok = host.remote.commit(".config/jig.yaml", "ci:\n  hold_label: x\n");
  host.remote.git("rm", "--quiet", ".config/jig.yaml");
  const work = host.remote.git("rev-parse", "--show-toplevel").trim();
  mkdirSync(join(work, ".config/jig.yaml"), { recursive: true });
  host.remote.put(".config/jig.yaml/nested", "not a file\n");
  host.remote.git("add", ".config/jig.yaml/nested");
  host.remote.git("commit", "--quiet", "-m", "directory policy");
  host.remote.git("push", "--quiet", "origin", "main");
  const directory = host.remote.show("rev-parse", "main");
  await copy.prepare("main", directory);

  expect(await copy.readPublicationPolicy(absent)).toEqual({
    status: "absent",
  });
  expect(await copy.readPublicationPolicy(ok)).toEqual({
    status: "ok",
    text: "ci:\n  hold_label: x\n",
  });
  expect(await copy.readPublicationPolicy(directory)).toEqual({
    status: "unreadable",
  });
  expect(await copy.readPublicationPolicy("0".repeat(40))).toEqual({
    status: "unreadable",
  });
});

test("a merge that arrived is not sent again, also when the base moved since", async () => {
  await using host = publisherScratch();
  const { resolved, claim } = host.conflict();
  const request = host.request(host.propose(resolved(BOTH)), claim);
  host.effects.killAfter = "git.push";
  await expect(host.start(trusting).publish(request)).rejects.toThrow(Killed);
  host.remote.commit("LATER.md", "later\n");
  host.remote.git("push", "--quiet", "origin", "main");
  host.effects.killAfter = undefined;
  expect(await host.start(trusting).publish(request)).toEqual(published);
  expect(host.effects.handOvers).toEqual(["git.push"]);
});

test("a merge that somebody pushed on top of has arrived", async () => {
  await using host = publisherScratch();
  const { resolved, claim } = host.conflict();
  const request = host.request(host.propose(resolved(BOTH)), claim);
  host.effects.killAfter = "git.push";
  await expect(host.start(trusting).publish(request)).rejects.toThrow(Killed);
  const { git, commit } = host.remote;
  git("fetch", "--quiet", "origin", BRANCH);
  git("checkout", "--quiet", "--detach", "FETCH_HEAD");
  const theirs = commit("THEIRS.md", "theirs\n");
  git("push", "--quiet", "origin", `HEAD:refs/heads/${BRANCH}`);
  host.effects.killAfter = undefined;
  expect(await host.start(trusting).publish(request)).toEqual(published);
  expect(host.effects.handOvers).toEqual(["git.push"]);
  expect(host.remote.show("rev-parse", BRANCH)).toBe(theirs);
});
