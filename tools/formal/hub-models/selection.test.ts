import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
  spawnSync,
  withoutLeakyGitEnv,
} from "../../../plugin/shared/guarded-git-spawn.ts";
import { loadIndex } from "./index-file.ts";
import { editFile, scratchRoot } from "./fixture.test-helper.ts";
import { ALL_PATHS, affectedRules } from "./selection.ts";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function git(root: string, ...args: string[]): void {
  const result = spawnSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args],
    {
      cwd: root,
      env: withoutLeakyGitEnv(),
      encoding: "utf8",
    },
  );
  if (result.status !== 0)
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
}

function committedRoot(): string {
  const root = scratchRoot();
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  return root;
}

function selected(root: string, base = "HEAD") {
  const index = loadIndex(root).index;
  if (index === undefined) throw new Error("index");
  return affectedRules(root, index, base);
}

describe("selecting the rules a change affects", () => {
  test("an edit to one model selects its rule and no other", () => {
    const root = committedRoot();
    editFile(
      root,
      "formal/quint/hub/recovery.qnt",
      (text) => `${text}\n// edit\n`,
    );
    const result = selected(root);
    expect(result.mode).toBe("affected");
    expect([...(result.rules ?? [])]).toEqual(["recovery"]);
  });

  test("an edit to an operation's specification selects the rules that model it", () => {
    const root = committedRoot();
    editFile(
      root,
      "design/hub-protocol/catalog-effects-and-extensions.md",
      (text) => `${text}\n`,
    );
    const result = selected(root);
    expect(result.mode).toBe("affected");
    expect(result.rules?.has("publication")).toBe(true);
    expect(result.rules?.has("scheduling")).toBe(false);
  });

  test("an edit to the index or the checker selects everything", () => {
    const indexRoot = committedRoot();
    editFile(indexRoot, "formal/hub/index.json", (text) => `${text}\n`);
    expect(selected(indexRoot).mode).toBe("all");
    const checkerRoot = committedRoot();
    mkdirSync(join(checkerRoot, "tools/formal/hub-models"), {
      recursive: true,
    });
    writeFileSync(
      join(checkerRoot, "tools/formal/hub-models/checks.ts"),
      "changed\n",
    );
    expect(selected(checkerRoot).mode).toBe("all");
  });

  test("a model file the index does not know selects everything", () => {
    const root = committedRoot();
    writeFileSync(
      join(root, "formal/quint/hub/extra.qnt"),
      "module extra {}\n",
    );
    expect(selected(root).mode).toBe("all");
  });

  test("a shared dependency, the chapter or the matrix selects everything", () => {
    for (const path of [
      "tools/packages/child.ts",
      "lib/tree-root.ts",
      "design/hub-verification.md",
      "design/hub-protocol/verification-matrix.md",
    ]) {
      const root = committedRoot();
      mkdirSync(join(root, dirname(path)), { recursive: true });
      writeFileSync(join(root, path), `${path} changed\n`);
      const result = selected(root);
      expect(result.mode, path).toBe("all");
      expect(result.reason, path).toContain(path);
    }
  });

  test("a catalog file the index does not name selects everything", () => {
    const root = committedRoot();
    writeFileSync(join(root, "design/hub-protocol/catalog-new.md"), "x\n");
    expect(selected(root).mode).toBe("all");
  });

  test("a file whose name needs quoting keeps its exact identity", () => {
    const root = committedRoot();
    writeFileSync(
      join(root, 'formal/quint/hub/odd "name".qnt'),
      "module odd {}\n",
    );
    const result = selected(root);
    expect(result.mode).toBe("all");
    expect(result.reason).toContain('formal/quint/hub/odd "name".qnt');
  });

  test("a moved specification file selects the rules of both sides", () => {
    const root = committedRoot();
    git(
      root,
      "mv",
      "design/hub-protocol/catalog-effects-and-extensions.md",
      "design/hub-protocol/catalog-moved.md",
    );
    const result = selected(root);
    expect(result.mode).toBe("all");
  });

  test("an unreadable base selects everything", () => {
    const root = committedRoot();
    const result = selected(root, "no-such-ref");
    expect(result.mode).toBe("all");
    expect(result.reason).toContain("running everything");
  });

  test("a change that touches no obligation selects nothing", () => {
    const root = committedRoot();
    mkdirSync(join(root, "docs"), { recursive: true });
    writeFileSync(join(root, "docs/unrelated.md"), "x\n");
    const result = selected(root);
    expect(result.mode).toBe("affected");
    expect(result.rules?.size).toBe(0);
  });
});

describe("the files every rule depends on", () => {
  const repo = resolve(import.meta.dir, "../../..");

  /** Every repository file the checker's entry point reaches by relative import. */
  function reached(): string[] {
    const seen = new Set<string>();
    const queue = [join(repo, "tools/formal/check-hub-models.ts")];
    for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
      if (seen.has(file) || !existsSync(file)) continue;
      seen.add(file);
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/(?:from|import)\s*\(?\s*"(\.[^"]+)"/g))
        queue.push(resolve(dirname(file), m[1] ?? ""));
    }
    return [...seen].map((file) => relative(repo, file));
  }

  test("every file the checker imports, directly or not, selects all rules", () => {
    const files = reached();
    expect(files).toContain("lib/record.ts");
    expect(files).toContain("plugin/shared/guards.ts");
    const uncovered = files.filter(
      (file) => !ALL_PATHS.some((p) => file === p || file.startsWith(p)),
    );
    expect(uncovered).toEqual([]);
  });
});
