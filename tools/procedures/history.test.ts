/** Two commits are read exactly as they were recorded, and nothing else of the repository can be reached or change the answer. */
import { afterAll, describe, expect, it } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import { requireUnshimmedGit } from "../../lib/test-helpers/unshimmed-git.ts";
import { skipsOnWindows } from "../../lib/test-helpers/windows-skip.ts";
import { spawnSync } from "../../plugin/shared/guarded-git-spawn.ts";
import {
  type ChangedPath,
  type History,
  type ListedFile,
  openHistory,
} from "./history.ts";
import {
  type Comparison,
  comparison,
  GIT_ENV,
  gitIn,
  scratch,
  type ScratchRepo,
  scratchRepo,
} from "./test-repo.ts";

const repository = "example/app";
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const shared = comparison();

const CHANGES: ChangedPath[] = [
  { status: "added", path: "a-new-file.txt" },
  { status: "renamed", path: "docs/unix.md", from: "docs/windows.md" },
  { status: "deleted", path: "gone.txt" },
  { status: "type-changed", path: "link.txt" },
  { status: "modified", path: "plugin/settings.ts" },
  { status: "renamed", path: "src/new-name.ts", from: "src/old-name.ts" },
];

async function open(
  gitDir: string,
  { base, head }: Pick<Comparison, "base" | "head"> = shared,
): Promise<History> {
  const got = await openHistory({ gitDir, repository, base, head });
  if (!got.ok) throw new Error(`${got.failure.code}: ${got.failure.reason}`);
  return got.value;
}

/** The temporary repositories this module leaves in the scratch directory. */
const leftovers = () =>
  readdirSync(tmpdir()).filter((name) => name.startsWith("jig-history-"));

afterAll(() => {
  expect(leftovers()).toEqual([]);
});

describe("changedPaths", () => {
  it("lists every change in byte order, with both names of a rename", async () => {
    const history = await open(shared.repo.gitDir);
    expect(await history.changedPaths()).toEqual({ ok: true, value: CHANGES });
    history.close();
  });

  it("is empty for a commit that changed nothing", async () => {
    const repo = scratchRepo();
    repo.write("a.txt", "a\n");
    const [base, head] = [repo.commit("one"), repo.commit("two")];
    const history = await open(repo.gitDir, { base, head });
    expect(await history.changedPaths()).toEqual({ ok: true, value: [] });
    history.close();
  });

  it("keeps odd names whole and sorts them by their bytes", async () => {
    const repo = scratchRepo();
    repo.write("a.txt", "a\n");
    const base = repo.commit("one");
    // By UTF-16 code unit the second of these would sort before the first.
    const names = [
      "￮.txt",
      "😀.txt",
      'quote".txt',
      "tab\tnl\n.txt",
      " a",
      "﻿mark",
    ];
    for (const name of names) repo.write(name, `${name} is its own text\n`);
    const head = repo.commit("two");
    const history = await open(repo.gitDir, { base, head });
    const got = await history.changedPaths();
    const byBytes = [...names].sort((a, b) =>
      Buffer.compare(Buffer.from(a), Buffer.from(b)),
    );
    expect(got.ok && got.value.map((change) => change.path)).toEqual(byBytes);
    history.close();
  });

  it("finds a rename among more files than git's own limit compares", async () => {
    const repo = scratchRepo();
    const body = (i: number) =>
      Array.from({ length: 12 }, (_, n) => `file ${i} row ${n}\n`).join("");
    for (let i = 0; i < 60; i++) repo.write(`old/a${i}`, body(i));
    const base = repo.commit("one");
    for (let i = 0; i < 60; i++) {
      repo.remove(`old/a${i}`);
      repo.write(`new/b${59 - i}`, `${body(i)}edited\n`);
    }
    const head = repo.commit("two");
    repo.git("config", "diff.renameLimit", "10");
    const limited = repo.git(
      "diff-tree",
      "-r",
      "-M",
      "-l10",
      "--name-status",
      base,
      head,
    );
    expect(limited).not.toContain("R");
    const history = await open(repo.gitDir, { base, head });
    const got = await history.changedPaths();
    expect(got.ok && got.value.map((change) => change.status)).toEqual(
      new Array(60).fill("renamed"),
    );
    history.close();
  });

  it("pairs names at half their content alike, and an empty file with none", async () => {
    const repo = scratchRepo();
    const rows = (kept: number, rest: string) =>
      Array.from({ length: 100 }, (_, i) =>
        i < kept ? `kept row ${i}\n` : `${rest} row ${i}\n`,
      ).join("");
    repo.write("alike/old", rows(100, "").replaceAll("kept", "near"));
    repo.write("apart/old", rows(100, ""));
    repo.write("blank/old", "");
    const base = repo.commit("one");
    for (const name of ["alike", "apart", "blank"]) repo.remove(`${name}/old`);
    repo.write("alike/new", rows(60, "other").replaceAll("kept", "near"));
    repo.write("apart/new", rows(40, "else"));
    repo.write("blank/new", "");
    const head = repo.commit("two");
    const history = await open(repo.gitDir, { base, head });
    expect(await history.changedPaths()).toEqual({
      ok: true,
      value: [
        { status: "renamed", path: "alike/new", from: "alike/old" },
        { status: "added", path: "apart/new" },
        { status: "deleted", path: "apart/old" },
        { status: "added", path: "blank/new" },
        { status: "deleted", path: "blank/old" },
      ],
    });
    history.close();
  });

  it("lists a submodule that moved, though its files are elsewhere", async () => {
    const repo = scratchRepo();
    repo.write(
      ".gitmodules",
      '[submodule "m"]\n\tpath = m\n\turl = ./m\n\tignore = all\n',
    );
    const at = (id: string, parents: string[]) => {
      repo.git("add", ".gitmodules");
      repo.git("update-index", "--add", "--cacheinfo", `160000,${id},m`);
      const tree = repo.git("write-tree");
      return repo.git("commit-tree", tree, ...parents, "-m", "move");
    };
    const base = at("1".repeat(40), []);
    const head = at("2".repeat(40), ["-p", base]);
    const history = await open(repo.gitDir, { base, head });
    expect(await history.changedPaths()).toEqual({
      ok: true,
      value: [{ status: "modified", path: "m" }],
    });
    history.close();
  });

  it("refuses a list too long to keep, even where the cut leaves whole entries", async () => {
    const repo = scratchRepo();
    const base = repo.commit("one");
    const blob = gitIn(repo.dir, ["hash-object", "-w", "--stdin"], "x");
    // Each entry of the list is 256 bytes, so the bound falls between two.
    const entries = Array.from(
      { length: 65_537 },
      (_, i) => `100644 blob ${blob}\t${String(i).padStart(253, "f")}\0`,
    );
    const tree = gitIn(repo.dir, ["mktree", "-z"], entries.join(""));
    const head = repo.git("commit-tree", tree, "-p", base, "-m", "two");
    const history = await open(repo.gitDir, { base, head });
    expect(await history.changedPaths()).toMatchObject({
      ok: false,
      failure: {
        code: "unreadable",
        reason: "example/app: the list of changed paths is too long",
      },
    });
    expect(history.gitFailure()).toBeNull();
    history.close();
  });

  it("refuses a list with a path that is not valid UTF-8, replacing nothing", async () => {
    const repo = scratchRepo();
    repo.write("a.txt", "a\n");
    const base = repo.commit("one");
    const blob = repo.git("rev-parse", "HEAD:a.txt");
    const tree = gitIn(
      repo.dir,
      ["mktree", "-z"],
      Buffer.concat([
        Buffer.from(`100644 blob ${blob}\tb`),
        Buffer.from([0xff, 0x00]),
      ]),
    );
    const head = repo.git("commit-tree", tree, "-p", base, "-m", "two");
    const history = await open(repo.gitDir, { base, head });
    expect(await history.changedPaths()).toMatchObject({
      ok: false,
      failure: {
        code: "unreadable",
        reason: "example/app: a changed path is not valid UTF-8",
      },
    });
    expect(history.gitFailure()).toBeNull();
    history.close();
  });
});

describe("readFile", () => {
  it("reads a file as it was at either commit", async () => {
    const history = await open(shared.repo.gitDir);
    const read = async (revision: "base" | "head", path: string) => {
      const got = await history.readFile(revision, path, 10_000);
      return got.ok ? text(got.value.bytes) : got.failure.code;
    };
    expect(await read("base", "plugin/settings.ts")).toContain("true");
    expect(await read("head", "plugin/settings.ts")).toContain("false");
    expect(await read("base", "a-new-file.txt")).toBe("not-found");
    expect(await read("head", "gone.txt")).toBe("not-found");
    history.close();
  });

  it("gives raw bytes up to the bound and says when there were more", async () => {
    const repo = scratchRepo();
    const bytes = new Uint8Array(3000).map((_, i) => i % 256);
    repo.write("empty", "");
    const base = repo.commit("one");
    repo.write("data", bytes);
    const head = repo.commit("two");
    const history = await open(repo.gitDir, { base, head });
    for (const [most, truncated] of [
      [3000, false],
      [2999, true],
      [0, true],
    ] as const)
      expect(await history.readFile("head", "data", most)).toEqual({
        ok: true,
        value: { bytes: Buffer.from(bytes.slice(0, most)), truncated },
      });
    expect(await history.readFile("head", "empty", 0)).toEqual({
      ok: true,
      value: { bytes: Buffer.from([]), truncated: false },
    });
    await expect(
      history.readFile("head", "data", Number.POSITIVE_INFINITY),
    ).rejects.toThrow("a whole number of bytes");
    history.close();
  });

  it("takes a path as a name, never as a pattern, a revision or a way out", async () => {
    const history = await open(shared.repo.gitDir);
    for (const path of [
      "",
      "/etc/hostname",
      "../app/kept.txt",
      "src/../kept.txt",
      "./kept.txt",
      "src//new-name.ts",
      "src/new-name.ts/",
      "kept*",
      ":(glob)**/settings.ts",
      ":/kept.txt",
      "kept.txt\u0000",
      "--help",
      `${shared.head}:kept.txt`,
    ])
      expect(await history.readFile("head", path, 100)).toMatchObject({
        ok: false,
        failure: { code: "not-found" },
      });
    history.close();
  });

  it("calls a link, a directory and a submodule unreadable, not absent", async () => {
    const repo = scratchRepo();
    repo.write("dir/file", "x\n");
    const base = repo.commit("one");
    repo.git("update-index", "--add", "--cacheinfo", `160000,${base},module`);
    const tree = repo.git("write-tree");
    const head = repo.git("commit-tree", tree, "-p", base, "-m", "two");
    const history = await open(repo.gitDir, { base, head });
    const code = async (on: History, path: string) => {
      const got = await on.readFile("head", path, 100);
      return got.ok ? "read" : got.failure.code;
    };
    expect(await code(history, "dir")).toBe("unreadable");
    expect(await code(history, "module")).toBe("unreadable");
    expect(await code(history, "module/file")).toBe("unreadable");
    expect(await code(history, "module/dir/file")).toBe("unreadable");
    expect(await code(history, "dir/file/below")).toBe("not-found");
    expect(await code(history, "dir/none/file")).toBe("not-found");
    expect(await code(history, "none/file")).toBe("not-found");
    expect(history.gitFailure()).toBeNull();
    const linked = await open(shared.repo.gitDir);
    expect(await code(linked, "link.txt")).toBe("unreadable");
    history.close();
    linked.close();
  });

  it("calls what a partial clone lacks unreadable, and fetches none of it", async () => {
    const { repo, base, head } = comparison();
    repo.git("config", "uploadpack.allowFilter", "true");
    const parent = scratch("procedures-partial");
    const from = `file://${repo.dir}`;
    gitIn(parent, ["clone", "-q", "--bare", "--filter=blob:none", from, "p"]);
    const gitDir = join(parent, "p");
    const lacking = () =>
      gitIn(gitDir, ["rev-list", "--objects", "--missing=print", head]).match(
        /^\?/gm,
      )?.length;
    const before = lacking();
    expect(before).toBeGreaterThan(0);
    const history = await open(gitDir, { base, head });
    const unreadable = { ok: false, failure: { code: "unreadable" } };
    expect(await history.readFile("head", "kept.txt", 100)).toMatchObject(
      unreadable,
    );
    const first = history.gitFailure();
    expect(first).toMatchObject({
      code: "unreadable",
      reason: "example/app: a file at the head could not be read",
      cause: { code: "child-failed", reason: "git exited 128" },
    });
    expect(await history.changedPaths()).toMatchObject(unreadable);
    expect(history.gitFailure()).toBe(first);
    expect(lacking()).toBe(before);
    history.close();
    // Ordinary git in the same clone would have fetched it.
    expect(gitIn(gitDir, ["cat-file", "blob", `${head}:kept.txt`])).toBe(
      "unchanged",
    );
  });

  it("reaches no other commit: not a later one, whatever revision a caller names", async () => {
    const { repo, base, head } = comparison();
    repo.write("later.txt", "the fix\n");
    repo.write("plugin/settings.ts", "export const on = null;\n");
    const later = repo.commit("later");
    const history = await open(repo.gitDir, { base, head });
    for (const revision of ["base", "head", later, "main", "HEAD"]) {
      const named = revision as "base" | "head";
      expect(await history.readFile(named, "later.txt", 100)).toMatchObject({
        ok: false,
        failure: { code: "not-found" },
      });
      const settings = await history.readFile(named, "plugin/settings.ts", 100);
      expect(settings.ok && text(settings.value.bytes)).not.toContain("null");
    }
    expect(Object.keys(history).sort()).toEqual([
      "base",
      "changedPaths",
      "close",
      "gitFailure",
      "gitVersion",
      "head",
      "listFiles",
      "readFile",
      "readFiles",
      "trees",
    ]);
    history.close();
  });
});

/** A commit on `parent` whose tree is exactly `entries`, as `git mktree` takes them. */
function commitOf(
  repo: ScratchRepo,
  parent: string,
  entries: string | Uint8Array,
): string {
  const tree = gitIn(repo.dir, ["mktree", "-z"], entries);
  return repo.git("commit-tree", tree, "-p", parent, "-m", "two");
}

describe("listFiles", () => {
  it("lists every name of either commit in byte order, saying which is no file", async () => {
    const repo = scratchRepo();
    repo.write("b/deep/file.ts", "x\n");
    repo.write('a "quoted"\tname', "y\n");
    const base = repo.commit("one");
    const blob = repo.git("rev-parse", "HEAD:b/deep/file.ts");
    repo.git("update-index", "--add", "--cacheinfo", `160000,${base},module`);
    repo.git("update-index", "--add", "--cacheinfo", `120000,${blob},link`);
    repo.git("update-index", "--add", "--cacheinfo", `100755,${blob},run`);
    const head = repo.git(
      "commit-tree",
      repo.git("write-tree"),
      "-p",
      base,
      "-m",
      "two",
    );
    const history = await open(repo.gitDir, { base, head });
    const files: ListedFile[] = [
      { path: 'a "quoted"\tname', kind: "file" },
      { path: "b/deep/file.ts", kind: "file" },
    ];
    expect(await history.listFiles("base")).toEqual({ ok: true, value: files });
    expect(await history.listFiles("head")).toEqual({
      ok: true,
      value: [
        ...files,
        { path: "link", kind: "link" },
        { path: "module", kind: "submodule" },
        { path: "run", kind: "file" },
      ],
    });
    expect(history.trees).toEqual({
      base: repo.git("rev-parse", `${base}^{tree}`),
      head: repo.git("rev-parse", `${head}^{tree}`),
    });
    history.close();
  });

  it("gives no list where a name is not valid UTF-8, or the list is cut", async () => {
    const repo = scratchRepo();
    repo.write("a.txt", "a\n");
    const base = repo.commit("one");
    const blob = repo.git("rev-parse", "HEAD:a.txt");
    const odd = Buffer.concat([
      Buffer.from(`100644 blob ${blob}\tb`),
      Buffer.from([0xff, 0x00]),
    ]);
    const many = Array.from(
      { length: 65_537 },
      (_, i) => `100644 blob ${blob}\t${String(i).padStart(253, "f")}\0`,
    );
    for (const [entries, reason] of [
      [odd, "example/app: a path at the head is not valid UTF-8"],
      [many.join(""), "example/app: the list of files at the head is too long"],
    ] as const) {
      const head = commitOf(repo, base, entries);
      const history = await open(repo.gitDir, { base, head });
      expect(await history.listFiles("head")).toMatchObject({
        ok: false,
        failure: { code: "unreadable", reason },
      });
      expect(history.gitFailure()).toBeNull();
      history.close();
    }
  });
});

describe("readFiles", () => {
  const most = { each: 10_000, together: 100_000 };

  it("reads many files at once, each whole and under its own name", async () => {
    const repo = scratchRepo();
    const bytes = new Uint8Array(3000).map((_, i) => i % 256);
    repo.write("data", bytes);
    repo.write("same/data", bytes);
    repo.write("empty", "");
    repo.write("odd\nname", "x\n");
    const base = repo.commit("one");
    repo.write("data", "later\n");
    const head = repo.commit("two");
    const history = await open(repo.gitDir, { base, head });
    const names = ["odd\nname", "data", "same/data", "empty"];
    const got = await history.readFiles("base", names, most);
    expect(got.ok && [...got.value]).toEqual([
      ["odd\nname", { ok: true, value: Buffer.from("x\n") }],
      ["data", { ok: true, value: Buffer.from(bytes) }],
      ["same/data", { ok: true, value: Buffer.from(bytes) }],
      ["empty", { ok: true, value: Buffer.from("") }],
    ]);
    const later = await history.readFiles("head", ["data"], most);
    expect(later.ok && later.value.get("data")).toEqual({
      ok: true,
      value: Buffer.from("later\n"),
    });
    const none = await history.readFiles("head", [], most);
    expect(none.ok && none.value.size).toBe(0);
    history.close();
  });

  it("answers for every path, and says why one has no content", async () => {
    const repo = scratchRepo();
    repo.write("dir/file", "small\n");
    repo.write("large", "x".repeat(101));
    const base = repo.commit("one");
    const blob = repo.git("rev-parse", "HEAD:dir/file");
    repo.git("update-index", "--add", "--cacheinfo", `160000,${base},module`);
    repo.git(
      "update-index",
      "--add",
      "--cacheinfo",
      `160000,${base},nested/module`,
    );
    repo.git("update-index", "--add", "--cacheinfo", `120000,${blob},link`);
    const tree = repo.git("write-tree");
    const head = repo.git("commit-tree", tree, "-p", base, "-m", "two");
    const history = await open(repo.gitDir, { base, head });
    const names = [
      "dir/file",
      "large",
      "link",
      "module",
      "module/x",
      "nested/module/subdir/file",
      "dir",
    ];
    const got = await history.readFiles("head", [...names, "none"], {
      each: 100,
      together: 100,
    });
    if (!got.ok) throw new Error(got.failure.reason);
    const codes = [...got.value].map(([path, content]) => [
      path,
      content.ok ? "read" : content.failure.code,
    ]);
    expect(codes).toEqual([
      ["dir/file", "read"],
      ["large", "too-large"],
      ["link", "unreadable"],
      ["module", "unreadable"],
      ["module/x", "unreadable"],
      ["nested/module/subdir/file", "unreadable"],
      ["dir", "unreadable"],
      ["none", "not-found"],
    ]);
    expect(history.gitFailure()).toBeNull();
    history.close();
  });

  it("reads none where they are too many bytes together", async () => {
    const repo = scratchRepo();
    repo.write("a", "a".repeat(60));
    repo.write("b", "b".repeat(60));
    const base = repo.commit("one");
    const head = repo.commit("two");
    const history = await open(repo.gitDir, { base, head });
    expect(
      await history.readFiles("head", ["a", "b"], { each: 60, together: 119 }),
    ).toMatchObject({
      ok: false,
      failure: {
        code: "unreadable",
        reason: "example/app: the files asked for at the head are too large",
      },
    });
    expect(history.gitFailure()).toBeNull();
    await expect(
      history.readFiles("head", [], { each: 1, together: -1 }),
    ).rejects.toThrow("a whole number of bytes");
    history.close();
  });

  it("reads a requested file when an unrelated name is not UTF-8", async () => {
    const repo = scratchRepo();
    repo.write("a.txt", "a\n");
    const bad = Buffer.concat([
      Buffer.from(`${repo.dir}/`),
      Buffer.from([0x66, 0xff, 0x2e, 0x74]),
    ]);
    writeFileSync(bad, "bad\n");
    const base = repo.commit("one");
    const head = repo.commit("two");
    const history = await open(repo.gitDir, { base, head });
    const got = await history.readFiles("head", ["a.txt"], {
      each: 10,
      together: 10,
    });
    expect(got.ok && got.value.get("a.txt")).toEqual({
      ok: true,
      value: Buffer.from("a\n"),
    });
    history.close();
  });

  it("answers not-found for a name no tree can hold, beside a valid sibling", async () => {
    const repo = scratchRepo();
    repo.write("a.txt", "a\n");
    const base = repo.commit("one");
    const head = repo.commit("two");
    const history = await open(repo.gitDir, { base, head });
    const invalid = ["../x", "a\0b", "", "./a.txt", "dir//a.txt"];
    const got = await history.readFiles("head", ["a.txt", ...invalid], {
      each: 10,
      together: 10,
    });
    if (!got.ok) throw new Error(got.failure.reason);
    expect(got.value.get("a.txt")).toEqual({
      ok: true,
      value: Buffer.from("a\n"),
    });
    for (const path of invalid)
      expect(got.value.get(path)).toMatchObject({
        ok: false,
        failure: { code: "not-found" },
      });
    expect(history.gitFailure()).toBeNull();
    history.close();
  });

  it("is git's own failure where a partial clone lacks a file", async () => {
    const { repo, base, head } = comparison();
    repo.git("config", "uploadpack.allowFilter", "true");
    const parent = scratch("procedures-partial-bulk");
    const from = `file://${repo.dir}`;
    gitIn(parent, ["clone", "-q", "--bare", "--filter=blob:none", from, "p"]);
    const history = await open(join(parent, "p"), { base, head });
    const reason = "example/app: a file at the head could not be read";
    expect(await history.readFiles("head", ["kept.txt"], most)).toMatchObject({
      ok: false,
      failure: { code: "unreadable", reason },
    });
    expect(history.gitFailure()).toMatchObject({ reason });
    history.close();
  });
});

describe("where a repository keeps its objects", () => {
  const { repo, base, head } = comparison({ name: 'odd "name": a' });
  const parent = scratch("procedures-layouts");
  const at = (name: string) => join(parent, name);
  repo.git("worktree", "add", "-q", "--detach", at("linked"), base);
  gitIn(parent, ["clone", "-q", "--bare", repo.dir, "bare.git"]);
  gitIn(parent, ["clone", "-q", "--shared", "--bare", repo.dir, "borrows.git"]);
  gitIn(parent, [
    "clone",
    "-q",
    "--shared",
    "--bare",
    at("borrows.git"),
    "twice.git",
  ]);
  mkdirSync(at("relative"));
  writeFileSync(at("relative/.git"), "gitdir: ../bare.git\n");
  gitIn(parent, ["init", "-q", "--bare", "nearby.git"]);
  writeFileSync(
    at("nearby.git/objects/info/alternates"),
    "../../bare.git/objects\n",
  );

  const layouts: [string, string][] = [
    ["an ordinary clone", repo.gitDir],
    ["a linked worktree, by its .git file", at("linked/.git")],
    [
      "a linked worktree, by its own git directory",
      join(repo.gitDir, "worktrees", "linked"),
    ],
    ["a bare repository", at("bare.git")],
    ["a .git file with a relative path", at("relative/.git")],
    ["a clone that borrows its objects", at("borrows.git")],
    ["a clone that borrows from one that borrows", at("twice.git")],
    ["a repository that borrows by a relative path", at("nearby.git")],
  ];
  for (const [name, gitDir] of layouts)
    it(`is found for ${name}`, async () => {
      const history = await open(gitDir, { base, head });
      expect(await history.changedPaths()).toEqual({
        ok: true,
        value: CHANGES,
      });
      history.close();
    });

  it("may use SHA-256 identifiers", async () => {
    const longer = comparison({ format: "sha256" });
    expect(longer.head).toHaveLength(64);
    const history = await open(longer.repo.gitDir, longer);
    expect(await history.changedPaths()).toEqual({ ok: true, value: CHANGES });
    history.close();
  });
});

describe("openHistory refuses", () => {
  const { repo, base, head } = shared;
  const merged = scratchRepo();
  merged.write("a", "a\n");
  const root = merged.commit("root");
  merged.git("checkout", "-q", "-b", "side");
  merged.write("b", "b\n");
  const side = merged.commit("side");
  merged.git("checkout", "-q", "main");
  merged.write("c", "c\n");
  const main = merged.commit("main");
  merged.git("merge", "-q", "--no-ff", "-m", "merge", "side");
  const merge = merged.git("rev-parse", "HEAD");
  merged.git("tag", "-a", "-m", "tag", "v1");
  const tag = merged.git("rev-parse", "v1");

  const refusal = async (
    gitDir: string,
    ids: { base: string; head: string },
  ): Promise<string> => {
    const got = await openHistory({ gitDir, repository, ...ids });
    if (!got.ok) return `${got.failure.code}: ${got.failure.reason}`;
    got.value.close();
    return "opened";
  };
  const form =
    "invalid: example/app: base and head must be full lower-case commit identifiers";
  const kinds =
    "invalid: example/app: base and head are identifiers of two different kinds";
  const parentage =
    "invalid: example/app: base is not the first parent of head";
  const noCommit = "invalid: example/app: head is not a commit";
  const noHead = "unreadable: example/app: the head commit could not be read";
  const noBase = "unreadable: example/app: the base commit could not be read";
  const noStore = "unreadable: example/app: its object store was not found";

  const ids: [string, { base: string; head: string }, string][] = [
    ["a ref's name", { base, head: "main" }, form],
    ["two names of one length", { base: "main", head: "HEAD" }, form],
    ["an expression", { base, head: `${head}^0` }, form],
    ["a short identifier", { base: base.slice(0, 39), head }, form],
    ["an upper-case identifier", { base, head: head.toUpperCase() }, form],
    ["identifiers of two kinds", { base: "a".repeat(64), head }, kinds],
    ["one commit twice", { base: head, head }, parentage],
    ["the two the wrong way round", { base: head, head: base }, parentage],
  ];
  for (const [name, pair, why] of ids)
    it(name, async () => {
      expect(await refusal(repo.gitDir, pair)).toBe(why);
    });

  it("a base that is not the head's first parent", async () => {
    const from = (base: string) =>
      refusal(merged.gitDir, { base, head: merge });
    expect(await from(main)).toBe("opened");
    expect(await from(side)).toBe(parentage);
    expect(await from(root)).toBe(parentage);
  });

  it("a root commit, a tag and a tree as the head", async () => {
    const tree = merged.git("rev-parse", "HEAD^{tree}");
    const to = (head: string) => refusal(merged.gitDir, { base: main, head });
    expect(await to(root)).toBe(parentage);
    expect(await to(tag)).toBe(noCommit);
    expect(await to(tree)).toBe(noCommit);
  });

  it("what it cannot read: an absent commit, a parent cut off, no repository", async () => {
    const absent = "0123456789abcdef0123456789abcdef01234567";
    expect(await refusal(repo.gitDir, { base, head: absent })).toBe(noHead);
    const input = { gitDir: repo.gitDir, repository, base, head: absent };
    expect(await openHistory(input)).toMatchObject({
      failure: {
        cause: { code: "child-failed", reason: "the object is not there" },
      },
    });
    const longer = { base: "a".repeat(64), head: "b".repeat(64) };
    expect(await refusal(repo.gitDir, longer)).toBe(noHead);
    const parent = scratch("procedures-shallow");
    gitIn(parent, ["clone", "-q", "--depth=1", `file://${repo.dir}`, "cut"]);
    const cut = join(parent, "cut", ".git");
    expect(await refusal(cut, { base, head })).toBe(noBase);
    writeFileSync(join(parent, "file"), "not a pointer\n");
    for (const gitDir of [join(parent, "none"), parent, join(parent, "file")])
      expect(await refusal(gitDir, { base, head })).toBe(noStore);
  });
});

describe("close", () => {
  it("removes the temporary repository, after which nothing can be read", async () => {
    const history = await open(shared.repo.gitDir);
    expect(leftovers()).toHaveLength(1);
    history.close();
    expect(leftovers()).toEqual([]);
    expect(await history.changedPaths()).toMatchObject({
      ok: false,
      failure: { code: "unreadable" },
    });
    expect(await history.readFile("head", "kept.txt", 10)).toMatchObject({
      ok: false,
      failure: { code: "unreadable" },
    });
    history.close();
  });
});

/** Open and read `shared` in another process with its own environment. */
function inAnotherProcess(
  env: Record<string, string>,
  paths?: readonly string[],
): unknown {
  const script = `
    import { openHistory } from ${JSON.stringify(join(import.meta.dir, "history.ts"))};
    const got = await openHistory(${JSON.stringify({
      gitDir: shared.repo.gitDir,
      repository,
      base: shared.base,
      head: shared.head,
    })});
    const paths = ${JSON.stringify(paths)};
    if (!got.ok) {
      console.log(JSON.stringify({ code: got.failure.code, reason: got.failure.reason }));
    } else {
      const history = got.value;
      try {
        if (paths) {
          const files = await history.readFiles("head", paths, { each: 100, together: 100 });
          console.log(JSON.stringify(files.ok && [...files.value].map(
            ([path, file]) => [path, file.ok ? "read" : file.failure.code],
          )));
        } else {
          const changes = await history.changedPaths();
          const file = await history.readFile("head", "kept.txt", 100);
          console.log(JSON.stringify({
            version: history.gitVersion, changes, kept: file.ok && new TextDecoder().decode(file.value.bytes),
          }));
        }
      } finally {
        history.close();
      }
    }
  `;
  const dir = scratch("procedures-process");
  writeFileSync(join(dir, "read.ts"), script);
  // The hostile variables are what this test is about, so they reach the child through a shell's exports.
  const exported = Object.entries(env).map(
    ([name, value]) => `${name}=${value}`,
  );
  const result = spawnSync(
    "env",
    [...exported, process.execPath, "--no-env-file", join(dir, "read.ts")],
    { cwd: dir, env: { PATH: GIT_ENV.PATH, TMPDIR: dir } },
  );
  expectSpawnExit({ ...result, exitCode: result.status }, 0);
  return JSON.parse(result.stdout);
}

describe.skipIf(
  skipsOnWindows("process-lifecycle", "stands in for git with shell scripts"),
)("the environment git runs in", () => {
  /** A `git` first on the search path that runs `script`; `$REAL` is the real one. */
  function fakeGit(script: string): { PATH: string; dir: string } {
    const dir = scratch("procedures-fake-git");
    writeFileSync(
      join(dir, "git"),
      `#!/bin/sh\nREAL='${requireUnshimmedGit()}'\n${script}\n`,
    );
    chmodSync(join(dir, "git"), 0o755);
    return { PATH: `${dir}:${GIT_ENV.PATH}`, dir };
  }

  it("batches lookups of missing paths and their parents", () => {
    const fake = fakeGit(
      `for arg; do
        if [ "$arg" = ls-tree ]; then
          printf 'lookup\\n' >> "$(dirname "$0")/lookups"
          break
        fi
      done
      exec "$REAL" "$@"`,
    );
    const paths = Array.from({ length: 70 }, (_, i) => `docs/absent/${i}.txt`);
    expect(inAnotherProcess({ PATH: fake.PATH }, paths)).toEqual(
      paths.map((path) => [path, "not-found"]),
    );
    expect(
      readFileSync(join(fake.dir, "lookups"), "utf8").trim().split("\n"),
    ).toHaveLength(3);
  });

  it("holds only what it names, whatever this process inherited", () => {
    const fake = fakeGit(
      `env | cut -d= -f1 | sort -u >> "$(dirname "$0")/names"\nexec "$REAL" "$@"`,
    );
    const hostile = scratch("procedures-hostile");
    writeFileSync(
      join(hostile, ".gitconfig"),
      "[diff]\n\trenames = false\n\torderFile = /nonexistent\n",
    );
    const got = inAnotherProcess({
      PATH: fake.PATH,
      HOME: hostile,
      XDG_CONFIG_HOME: hostile,
      GIT_DIR: hostile,
      GIT_WORK_TREE: hostile,
      GIT_OBJECT_DIRECTORY: hostile,
      GIT_REPLACE_REF_BASE: "refs/other/",
      GIT_GRAFT_FILE: join(hostile, "grafts"),
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "diff.orderFile",
      GIT_CONFIG_VALUE_0: "/nonexistent",
      GIT_EXTERNAL_DIFF: "false",
      GIT_LITERAL_PATHSPECS: "0",
      SYNTHETIC_TOKEN: "inherited",
    });
    expect(got).toMatchObject({
      changes: { ok: true, value: CHANGES },
      kept: "unchanged\n",
    });
    const names = readFileSync(join(fake.dir, "names"), "utf8");
    // A shell adds its own working directory and nesting to what it was given.
    const given = [...new Set(names.trim().split("\n"))].filter(
      (name) => !["PWD", "OLDPWD", "SHLVL", "_"].includes(name),
    );
    expect(given.sort()).toEqual([
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_ATTR_NOSYSTEM",
      "GIT_CONFIG_GLOBAL",
      "GIT_CONFIG_NOSYSTEM",
      "GIT_NO_LAZY_FETCH",
      "GIT_NO_REPLACE_OBJECTS",
      "GIT_TERMINAL_PROMPT",
      "LC_ALL",
      "PATH",
    ]);
  });

  it("needs a git that can be told to fetch nothing", () => {
    const answers = (version: string) =>
      inAnotherProcess({
        PATH: fakeGit(
          `[ "$*" = "version" ] && { echo "${version}"; exit 0; }\nfor a; do [ "$a" = version ] && { echo "${version}"; exit 0; }; done\nexec "$REAL" "$@"`,
        ).PATH,
      });
    expect(answers("git version 2.44.4")).toEqual({
      code: "unreadable",
      reason:
        "example/app: git 2.45 or newer is needed, which can be told to fetch no missing object",
    });
    expect(answers("git version 1.99.0")).toMatchObject({ code: "unreadable" });
    expect(answers("no version")).toMatchObject({ code: "unreadable" });
    expect(answers("git version 2.45.0")).toMatchObject({ version: "2.45.0" });
    expect(answers("git version 3.0.0.rc1 (Example 1)")).toMatchObject({
      version: "3.0.0.rc1",
    });
  });

  it("is refused where no temporary repository can be made", () => {
    const TMPDIR = join(scratch("procedures-no-room"), "none");
    expect(inAnotherProcess({ TMPDIR })).toEqual({
      code: "unreadable",
      reason: "example/app: no temporary repository could be made",
    });
  });

  it("is refused where there is no git at all", () => {
    expect(inAnotherProcess({ PATH: scratch("procedures-empty") })).toEqual({
      code: "unreadable",
      reason: "example/app: git could not be run",
    });
  });
});
