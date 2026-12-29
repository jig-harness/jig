/**
 * Collection of the agent tool's worktrees: outside the declared roots,
 * regenerable and ignored content, and the final proof and removal window.
 */
import { afterAll, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { skipsOnWindows } from "../../../../lib/test-helpers/windows-skip.ts";
import { dump } from "../../../../plugin/shared/yaml.ts";
import {
  cleanupFixtures,
  gc,
  idle,
  line,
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
});
