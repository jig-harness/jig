/**
 * Which ignored content a rule accounts for: Jig's marked working files and
 * a tool's self-marked cache are set aside, each with its rule, and anything
 * else is named as content no rule accounts for.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  CACHEDIR_TAG_SIGNATURE,
  HANDOFF_MACHINE_BLOCK,
} from "../../shared/disposable-mark.ts";
import { classifyIgnored } from "../kinds/worktree-ignored.ts";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});
function tree(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "gc-ignored-marks-"));
  roots.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    if (path.endsWith("/")) mkdirSync(join(root, path), { recursive: true });
    else writeFileSync(join(root, path), content);
  }
  return root;
}
function classify(root: string, paths: string[]) {
  const result = classifyIgnored(root, paths);
  if (!result.ok) throw new Error(result.failure.reason);
  return result.value;
}
const TAG = `${CACHEDIR_TAG_SIGNATURE}\n# a cache\n`;
const HANDOFF = `# Drive handoff — PR #7\n\n${HANDOFF_MACHINE_BLOCK}\n\nnotes\n`;

describe("marked ignored content", () => {
  test("Jig's working files and the default cache are set aside with their rules", () => {
    const root = tree({
      ".context/scratch/reply.md": "draft\n",
      ".context/drive-mailbox/CACHEDIR.TAG": TAG,
      ".context/drive-mailbox/inbox.jsonl": "{}\n",
      ".context/pr-drive-7.md": HANDOFF,
      ".context/empty/": "",
      ".fallow/.gitignore": "# written by the tool\n*\n",
      ".fallow/cache.bin": "x",
    });
    expect(classify(root, [".context/", ".fallow/"])).toEqual({
      rebuildable: [],
      setAside: [
        { path: ".context/drive-mailbox/", rule: "cache-tag" },
        { path: ".context/empty/", rule: "empty" },
        { path: ".context/pr-drive-7.md", rule: "drive-handoff" },
        { path: ".context/scratch/", rule: "jig-scratch" },
        { path: ".fallow/", rule: "regenerable-path" },
      ],
      other: [],
    });
  });

  test("content no rule accounts for is named beside what is set aside", () => {
    const root = tree({
      ".context/scratch/reply.md": "draft\n",
      ".context/msg.txt": "a person's note\n",
      ".context/facet-move/record.json": "{}\n",
      ".env": "SECRET=1\n",
    });
    expect(classify(root, [".context/", ".env"])).toEqual({
      rebuildable: [],
      setAside: [{ path: ".context/scratch/", rule: "jig-scratch" }],
      other: [".context/facet-move/", ".context/msg.txt", ".env"],
    });
  });

  test("a process-owned context's loose working files and directories are set aside", () => {
    const root = tree({
      ".context/gates.log": "gate output\n",
      ".context/scratch-msg.txt": "commit message\n",
      ".context/batch/notes.md": "working notes\n",
      ".context/batch/nested/threads.json": "[]\n",
      ".context/scratch/reply.md": "discard this\n",
    });
    expect(
      classifyIgnored(
        root,
        [".context/"],
        undefined,
        undefined,
        undefined,
        true,
      ),
    ).toEqual({
      ok: true,
      value: {
        rebuildable: [],
        setAside: [
          { path: ".context/batch/", rule: "process-context" },
          { path: ".context/gates.log", rule: "process-context" },
          { path: ".context/scratch/", rule: "jig-scratch" },
          { path: ".context/scratch-msg.txt", rule: "process-context" },
        ],
        other: [],
      },
    });
  });

  test("loose context files listed one by one are set aside in a process-owned checkout", () => {
    const root = tree({
      ".context/err.txt": "error\n",
      ".context/closing-report.json": "{}\n",
    });
    expect(
      classifyIgnored(
        root,
        [".context/closing-report.json", ".context/err.txt"],
        undefined,
        undefined,
        undefined,
        true,
      ),
    ).toEqual({
      ok: true,
      value: {
        rebuildable: [],
        setAside: [
          { path: ".context/closing-report.json", rule: "process-context" },
          { path: ".context/err.txt", rule: "process-context" },
        ],
        other: [],
      },
    });
  });

  test("a process-owned context keeps its retained records beside loose files", () => {
    const root = tree({
      ".context/gates.log": "gate output\n",
      ".context/unfiled/pending.json": "{}\n",
      ".context/decide/issue-7/decision.json": "{}\n",
    });
    expect(
      classifyIgnored(
        root,
        [".context/"],
        undefined,
        undefined,
        undefined,
        true,
      ),
    ).toEqual({
      ok: true,
      value: {
        rebuildable: [],
        setAside: [{ path: ".context/gates.log", rule: "process-context" }],
        other: [".context/decide/", ".context/unfiled/"],
      },
    });
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "an unreadable path under a process-owned context still vetoes",
    () => {
      const root = tree({ ".context/batch/locked/notes.md": "notes\n" });
      const locked = join(root, ".context/batch/locked");
      chmodSync(locked, 0o000);
      try {
        const result = classifyIgnored(
          root,
          [".context/"],
          undefined,
          undefined,
          undefined,
          true,
        );
        if (!result.ok) throw new Error(result.failure.reason);
        expect(result.value.setAside).toEqual([]);
        expect(result.value.other).toEqual([".context/batch/locked/"]);
        expect(result.value.unreadable).toEqual([
          ".context/batch/locked/: EACCES",
        ]);
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );

  test("loose context files outside a process-owned checkout still veto", () => {
    const root = tree({ ".context/gates.log": "gate output\n" });
    expect(classify(root, [".context/"])).toEqual({
      rebuildable: [],
      setAside: [],
      other: [".context/"],
    });
  });

  test("process-owned retained records outrank disposable directory marks", () => {
    const root = tree({
      ".context/unfiled/CACHEDIR.TAG": TAG,
      ".context/unfiled/pending.json": "{}\n",
      ".context/facet-move/CACHEDIR.TAG": TAG,
      ".context/facet-move/rollback.json": "{}\n",
    });
    expect(
      classifyIgnored(
        root,
        [".context/"],
        undefined,
        undefined,
        undefined,
        true,
      ),
    ).toEqual({
      ok: true,
      value: {
        rebuildable: [],
        setAside: [],
        other: [".context/facet-move/", ".context/unfiled/"],
      },
    });
  });

  test("process-owned retained records expand a collapsed context directory", () => {
    const root = tree({
      ".context/CACHEDIR.TAG": TAG,
      ".context/unfiled/pending.json": "{}\n",
      ".context/facet-move/rollback.json": "{}\n",
      ".context/scout-findings.md": "findings\n",
    });
    expect(
      classifyIgnored(
        root,
        [".context/"],
        undefined,
        undefined,
        undefined,
        true,
      ),
    ).toEqual({
      ok: true,
      value: {
        rebuildable: [],
        setAside: [{ path: ".context/CACHEDIR.TAG", rule: "process-context" }],
        other: [
          ".context/facet-move/",
          ".context/scout-findings.md",
          ".context/unfiled/",
        ],
      },
    });
  });

  test("a retained context directory is not hidden as a dependency tree", () => {
    const root = tree({
      "package.json": '{"packageManager":"bun@1.4.4"}\n',
      "bun.lock": "\n",
      ".context/unfiled/node_modules/pkg/index.js": "module.exports = {}\n",
    });
    expect(
      classifyIgnored(
        root,
        [".context/"],
        undefined,
        undefined,
        undefined,
        true,
      ),
    ).toEqual({
      ok: true,
      value: {
        rebuildable: [],
        setAside: [],
        other: [".context/unfiled/"],
      },
    });
  });

  test("a tagged process context without retained records is set aside", () => {
    const root = tree({
      ".context/CACHEDIR.TAG": TAG,
      ".context/cache.bin": "cache\n",
    });
    expect(
      classifyIgnored(
        root,
        [".context/"],
        undefined,
        undefined,
        undefined,
        true,
      ),
    ).toEqual({
      ok: true,
      value: {
        rebuildable: [],
        setAside: [{ path: ".context/", rule: "cache-tag" }],
        other: [],
      },
    });
  });

  test("a directory nothing inside accounts for stays one named entry", () => {
    const root = tree({ "notes/a.md": "a\n", "notes/deep/b.md": "b\n" });
    expect(classify(root, ["notes/"]).other).toEqual(["notes/"]);
  });

  test("paths git lists one by one inside a marked directory are set aside by it", () => {
    const root = tree({
      "cache/CACHEDIR.TAG": TAG,
      "cache/blob": "x",
    });
    expect(classify(root, ["cache/blob"]).setAside).toEqual([
      { path: "cache/blob", rule: "cache-tag" },
    ]);
  });

  test("a mark that does not hold is no mark", () => {
    const root = tree({
      "unsigned/CACHEDIR.TAG": "not the signature\n",
      "unsigned/blob": "x",
      "partial/.gitignore": "*\n!keep.txt\n",
      "partial/keep.txt": "x",
      ".context/pr-drive-8.md": "# a note of the same name\n",
      "elsewhere/pr-drive-9.md": HANDOFF,
      "real-scratch/reply.md": "x",
      "tagged-target/CACHEDIR.TAG": TAG,
    });
    symlinkSync(join(root, "real-scratch"), join(root, ".context", "scratch"));
    symlinkSync(
      join(root, "tagged-target", "CACHEDIR.TAG"),
      join(root, "unsigned", "linked.TAG"),
    );
    mkdirSync(join(root, "linked-tag"));
    symlinkSync(
      join(root, "tagged-target", "CACHEDIR.TAG"),
      join(root, "linked-tag", "CACHEDIR.TAG"),
    );
    const content = classify(root, [
      "unsigned/",
      "partial/",
      ".context/",
      "elsewhere/",
      "linked-tag/",
    ]);
    expect(content.setAside).toEqual([]);
    expect(content.other).toEqual([
      "unsigned/",
      "partial/",
      ".context/",
      "elsewhere/",
      "linked-tag/",
    ]);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a path that cannot be read is named, not a failed proof",
    () => {
      const root = tree({ "locked/inner/a.md": "a\n" });
      chmodSync(join(root, "locked"), 0o000);
      try {
        expect(classify(root, ["locked/", "gone/"]).other).toEqual([
          "locked/",
          "gone/",
        ]);
      } finally {
        chmodSync(join(root, "locked"), 0o700);
      }
    },
  );

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a collapsed directory retains unreadable evidence",
    () => {
      const root = tree({ "notes/locked/inner.md": "keep\n" });
      const locked = join(root, "notes", "locked");
      chmodSync(locked, 0o000);
      try {
        expect(classify(root, ["notes/"])).toEqual({
          rebuildable: [],
          setAside: [],
          other: ["notes/locked/"],
          unreadable: ["notes/locked/: EACCES"],
        });
      } finally {
        chmodSync(locked, 0o700);
      }
    },
  );

  test("a dependency directory is still rebuildable beside the marks", () => {
    const root = tree({
      "package.json": "{}\n",
      "package-lock.json": "{}\n",
      "node_modules/pkg/index.js": "",
      ".context/scratch/x": "",
    });
    expect(classify(root, [".context/", "node_modules/"])).toEqual({
      rebuildable: ["node_modules/"],
      setAside: [{ path: ".context/scratch/", rule: "jig-scratch" }],
      other: [],
    });
  });
});

describe("declared regenerable ignored paths", () => {
  test("a declaration covers only itself and descendants, including a collapsed parent", () => {
    const root = tree({
      "build/cache/blob": "cache",
      "build/cache-copy/note": "keep",
      "build/note": "keep",
      "output.bin": "output",
    });
    expect(
      classifyIgnored(root, ["build/", "output.bin"], undefined, [
        "build/cache",
        "output.bin",
      ]),
    ).toMatchObject({
      ok: true,
      value: {
        setAside: [
          { path: "build/cache/", rule: "regenerable-path" },
          { path: "output.bin", rule: "regenerable-path" },
        ],
        other: ["build/cache-copy/", "build/note"],
      },
    });
  });

  test("a symlink or a path beneath one has no declaration proof", () => {
    const root = tree({ "real/cache/blob": "keep" });
    symlinkSync(join(root, "real"), join(root, "linked"));
    expect(
      classifyIgnored(root, ["linked", "linked/cache/"], undefined, [
        "linked",
        "linked/cache",
      ]),
    ).toMatchObject({
      ok: true,
      value: { setAside: [], other: ["linked", "linked/cache/"] },
    });
  });

  test("a configured empty list disables default caches", () => {
    const root = tree({ ".fallow/cache.bin": "cache" });
    expect(classifyIgnored(root, [".fallow/"], undefined, [])).toMatchObject({
      ok: true,
      value: { setAside: [], other: [".fallow/"] },
    });
  });
});

describe("ignored links to tracked content", () => {
  const TRACKED = new Set([
    ".claude",
    ".claude/skills",
    ".claude/skills/review",
    ".claude/skills/review/SKILL.md",
    "README.md",
  ]);
  function linked(): string {
    return tree({
      ".claude/skills/review/SKILL.md": "# review\n",
      "README.md": "# readme\n",
      ".env.local": "SECRET=1\n",
    });
  }

  test("a link to a tracked directory or file in the same worktree is set aside", () => {
    const root = linked();
    mkdirSync(join(root, ".agents", "skills"), { recursive: true });
    symlinkSync(
      "../../.claude/skills/review",
      join(root, ".agents", "skills", "review"),
    );
    symlinkSync(join(root, "README.md"), join(root, "readme-link"));
    expect(
      classifyIgnored(
        root,
        [".agents/", "readme-link"],
        undefined,
        undefined,
        TRACKED,
      ),
    ).toEqual({
      ok: true,
      value: {
        rebuildable: [],
        setAside: [
          { path: ".agents/skills/review", rule: "tracked-link" },
          { path: "readme-link", rule: "tracked-link" },
        ],
        other: [],
      },
    });
  });

  test("a link to an ignored path, outside the worktree, or to nothing keeps its content named", () => {
    const root = linked();
    const outside = tree({ ".claude/skills/review/SKILL.md": "# elsewhere\n" });
    symlinkSync(".env.local", join(root, "env-link"));
    symlinkSync(
      join(outside, ".claude", "skills", "review"),
      join(root, "away"),
    );
    symlinkSync(".claude/skills/gone", join(root, "dangling"));
    symlinkSync(
      `../${basename(outside)}/.claude/skills/review`,
      join(root, "climbs-out"),
    );
    expect(
      classifyIgnored(
        root,
        ["away", "climbs-out", "dangling", "env-link"],
        undefined,
        undefined,
        TRACKED,
      ),
    ).toEqual({
      ok: true,
      value: {
        rebuildable: [],
        setAside: [],
        other: ["away", "climbs-out", "dangling", "env-link"],
        unreadable: ["dangling: ENOENT"],
      },
    });
  });

  test("a chain that leaves the worktree and comes back is not a tracked link", () => {
    const root = linked();
    const outside = tree({});
    symlinkSync(join(root, "README.md"), join(outside, "back"));
    symlinkSync(join(outside, "back"), join(root, "hop"));
    symlinkSync("hop", join(root, "chain"));
    expect(
      classifyIgnored(root, ["chain", "hop"], undefined, undefined, TRACKED),
    ).toEqual({
      ok: true,
      value: { rebuildable: [], setAside: [], other: ["chain", "hop"] },
    });
  });

  test("a chain of links inside the worktree is a tracked link", () => {
    const root = linked();
    symlinkSync("README.md", join(root, "inner"));
    symlinkSync("inner", join(root, "chain"));
    expect(
      classifyIgnored(root, ["chain"], undefined, undefined, TRACKED),
    ).toEqual({
      ok: true,
      value: {
        rebuildable: [],
        setAside: [{ path: "chain", rule: "tracked-link" }],
        other: [],
      },
    });
  });

  test("does not collapse dot-dot before following an intermediate link", () => {
    const root = linked();
    const outside = tree({ "README.md": "outside\n" });
    symlinkSync(outside, join(root, "out"));
    symlinkSync("out/../README.md", join(root, "through-out"));
    expect(
      classifyIgnored(root, ["through-out"], undefined, undefined, TRACKED),
    ).toEqual({
      ok: true,
      value: { rebuildable: [], setAside: [], other: ["through-out"] },
    });
  });

  test("accepts an absolute target from an intermediate in-worktree link", () => {
    const root = linked();
    symlinkSync(join(root, ".claude"), join(root, "portal"));
    symlinkSync("portal/skills/review/SKILL.md", join(root, "link"));
    expect(
      classifyIgnored(root, ["link"], undefined, undefined, TRACKED),
    ).toMatchObject({
      value: { setAside: [{ path: "link", rule: "tracked-link" }] },
    });
  });

  test("rejects dot-dot after a regular file in a link target", () => {
    const root = linked();
    symlinkSync("README.md/../README.md", join(root, "link"));
    expect(
      classifyIgnored(root, ["link"], undefined, undefined, TRACKED),
    ).toMatchObject({ value: { setAside: [], other: ["link"] } });
  });

  test("without the tracked paths no link is set aside", () => {
    const root = linked();
    symlinkSync("README.md", join(root, "readme-link"));
    expect(classify(root, ["readme-link"]).other).toEqual(["readme-link"]);
  });
});
