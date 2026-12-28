import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { rmSync, symlinkSync } from "node:fs";
import { mapResolution, ok } from "./check-resolution-fixture.ts";
import { CONFIG_BASE, CONFIG_COMBINED, type Run, Scratch } from "./scratch.ts";

let s: Scratch;
beforeEach(() => {
  s = new Scratch();
  mapResolution(s);
});
afterEach(() => s.cleanup());

function record(...args: string[]): Run {
  return s.script("record.ts", args);
}
function check(...args: string[]): Run {
  return s.script("check-resolution.ts", args);
}

describe("an untracked .gitattributes file beside an automatically merged file", () => {
  beforeEach(() => {
    s.git("merge", "--abort");
    s.git("checkout", "-q", "main");
    s.commit("Add the guide", { "docs/guide.md": "guide\n" });
    s.git("checkout", "-q", "feature");
    ok(s.gitTry("merge", "main"), 1);
    ok(s.script("conflict-map.ts"), 0);
    s.write("src/config.ts", CONFIG_COMBINED);
    s.git("add", "src/config.ts");
    ok(record("src/config.ts", "combined"), 0);
    ok(check(), 0);
  });

  it("does not hide a conflict marker staged in a path it governs", () => {
    s.write(
      "docs/guide.md",
      "<<<<<<< ours\nguide\n=======\nother\n>>>>>>> theirs\n",
    );
    s.git("add", "docs/guide.md");
    s.write("docs/.gitattributes", "*.md conflict-marker-size=9\n");
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      "PROBLEM docs/guide.md:1: conflict marker in a staged file",
    );
  });
});

describe("a conflict-marker-size changed after the markers were written", () => {
  beforeEach(() => {
    s.git("merge", "--abort");
    s.commit("Mark conflicts with nine characters", {
      ".gitattributes": "src/config.ts conflict-marker-size=9\n",
    });
    ok(s.gitTry("merge", "main"), 1);
    ok(s.script("conflict-map.ts"), 0);
    expect(s.read("src/config.ts")).toContain("<<<<<<<<< ");
    s.git("add", "src/config.ts");
    ok(record("src/config.ts", "combined"), 0);
  });

  it("still finds the markers git wrote once the attribute and the map move to another size", () => {
    s.write(".gitattributes", "src/config.ts conflict-marker-size=7\n");
    s.git("add", ".gitattributes");
    ok(s.script("conflict-map.ts"), 0);
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      "PROBLEM src/config.ts:2: conflict marker left in the staged file",
    );
  });
});

describe("attributes the commit does not carry", () => {
  /** Stage src/config.ts with git's markers still in it, recorded combined. */
  function stageWithMarkers(): void {
    s.git("add", "src/config.ts");
    ok(record("src/config.ts", "combined"), 0);
  }

  it("a staged link named .gitattributes does not make a mapped path binary", () => {
    symlinkSync("* -diff", `${s.root}/.gitattributes`);
    s.git("add", ".gitattributes");
    ok(s.script("conflict-map.ts"), 0);
    stageWithMarkers();
    const r = check();
    ok(r, 1);
    expect(r.stdout).toMatch(
      /PROBLEM src\/config\.ts:\d+: conflict marker left in the staged file/,
    );
  });

  it("markers written at a size only an untracked file declares are found", () => {
    s.git("merge", "--abort");
    s.write("src/.gitattributes", "*.ts conflict-marker-size=9\n");
    s.write(".git/info/exclude", "/src/.gitattributes\n");
    expect(
      s.gitTry("-c", "merge.conflictStyle=diff3", "merge", "main").code,
    ).not.toBe(0);
    expect(s.read("src/config.ts")).toContain("<<<<<<<<< ");
    ok(s.script("conflict-map.ts"), 0);
    stageWithMarkers();
    const r = check();
    ok(r, 1);
    expect(r.stdout).toMatch(
      /PROBLEM src\/config\.ts:\d+: conflict marker left in the staged file/,
    );
  });

  it("info/attributes, core.attributesFile and the system's file do not make a mapped path binary", () => {
    s.write(".git/info/attributes", "src/config.ts -diff\n");
    s.write("user-attributes", "src/config.ts binary\n");
    s.git("config", "core.attributesFile", `${s.root}/user-attributes`);
    ok(s.script("conflict-map.ts"), 0);
    stageWithMarkers();
    const r = check();
    ok(r, 1);
    expect(r.stdout).toMatch(
      /PROBLEM src\/config\.ts:\d+: conflict marker left in the staged file/,
    );
  });

  it("an attribute outside the commit does not hide markers in another staged file", () => {
    s.write(".git/info/attributes", "notes.txt -diff\n");
    s.write(
      "notes.txt",
      "one\n<<<<<<< HEAD\ntwo\n=======\nthree\n>>>>>>> main\n",
    );
    s.git("add", "notes.txt");
    ok(s.script("conflict-map.ts"), 0);
    const r = check();
    expect(r.stdout).toContain(
      "PROBLEM notes.txt:2: conflict marker in a staged file",
    );
  });

  it("markers written at a size from a file removed before the first map are found", () => {
    s.git("merge", "--abort");
    s.write("src/.gitattributes", "*.ts conflict-marker-size=9\n");
    s.write(".git/info/exclude", "/src/.gitattributes\n");
    expect(
      s.gitTry("-c", "merge.conflictStyle=diff3", "merge", "main").code,
    ).not.toBe(0);
    expect(s.read("src/config.ts")).toContain("<<<<<<<<< ");
    rmSync(`${s.root}/src/.gitattributes`);
    ok(s.script("conflict-map.ts"), 0);
    stageWithMarkers();
    const r = check();
    ok(r, 1);
    expect(r.stdout).toMatch(
      /PROBLEM src\/config\.ts:\d+: conflict marker left in the staged file/,
    );
  });

  /**
   * Leaves the setup's merge and branches base2 from the root commit with
   * `files`, then feature2 from base2. Each side changes src/config.ts and
   * its own files; `onFeature` runs on feature2 before its commit. Ends on
   * feature2.
   */
  function branchFromRoot(
    files: Record<string, string>,
    feature: Record<string, string>,
    main: Record<string, string>,
    onFeature?: () => void,
  ): void {
    const root = s.git("rev-list", "--max-parents=0", "main").trim();
    s.git("checkout", "-q", "-b", "base2", root);
    s.commit("Add the files", files);
    s.git("checkout", "-q", "-b", "feature2");
    onFeature?.();
    s.commit("Feature", {
      ...feature,
      "src/config.ts": CONFIG_BASE.replace(
        "  retries: 3,\n",
        "  retries: 3,\n  timeoutOverride: true,\n",
      ),
    });
    s.git("checkout", "-q", "base2");
    s.commit("Main", {
      ...main,
      "src/config.ts": CONFIG_BASE.replace("retries: 3", "retries: 5"),
    });
    s.git("checkout", "-q", "feature2");
  }

  const GUIDE = "one\ntwo\nthree\nfour\nfive\n";

  /** Branches whose guide a keep-ours driver would merge, when selected. */
  function branchGuide(featureFiles: Record<string, string> = {}): void {
    branchFromRoot(
      { "docs/guide.md": GUIDE },
      { ...featureFiles, "docs/guide.md": GUIDE.replace("one", "ONE") },
      { "docs/guide.md": GUIDE.replace("five", "FIVE") },
    );
  }

  /**
   * Merges base2, which the keep-ours driver resolves for the guide, maps it,
   * records src/config.ts combined and expects the check to refuse the guide.
   */
  function mergeExpectingNoAutomaticGuide(): void {
    ok(s.gitTry("merge", "base2"), 1);
    expect(s.read("docs/guide.md")).toBe(GUIDE.replace("one", "ONE"));
    ok(s.script("conflict-map.ts"), 0);
    combineConfig();
    const r = check();
    ok(r, 1);
    expect(r.stdout).toContain(
      "PROBLEM docs/guide.md: staged content differs from Git's automatic result",
    );
  }

  /** src/config.ts merged by hand, staged and recorded combined. */
  function combineConfig(): void {
    s.write(
      "src/config.ts",
      CONFIG_BASE.replace(
        "  retries: 3,\n",
        "  retries: 5,\n  timeoutOverride: true,\n",
      ),
    );
    s.git("add", "src/config.ts");
    ok(record("src/config.ts", "combined"), 0);
  }

  it("a merge driver only an untracked file selects does not make its result automatic", () => {
    s.git("merge", "--abort");
    s.git("config", "merge.keepours.driver", "true");
    branchGuide();
    s.write("docs/.gitattributes", "*.md merge=keepours\n");
    s.write(".git/info/exclude", "/docs/.gitattributes\n");
    mergeExpectingNoAutomaticGuide();
  });

  for (const [name, configure] of [
    [
      "the user's configuration",
      () => s.git("config", "--global", "merge.keepours.driver", "true"),
    ],
    [
      "the environment",
      () =>
        Object.assign(s.env, {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "merge.keepours.driver",
          GIT_CONFIG_VALUE_0: "true",
        }),
    ],
  ] as const)
    it(`a merge driver ${name} configures does not make its result automatic`, () => {
      s.git("merge", "--abort");
      configure();
      branchGuide({ "docs/.gitattributes": "*.md merge=keepours\n" });
      mergeExpectingNoAutomaticGuide();
    });

  it("the automatic result detects renames as the repository's settings do", () => {
    s.git("merge", "--abort");
    s.git("config", "merge.directoryRenames", "true");
    branchFromRoot({ "docs/x.md": "x\n" }, {}, { "docs/y.md": "y\n" }, () =>
      s.git("mv", "docs", "guide"),
    );
    ok(s.gitTry("merge", "base2"), 1);
    expect(s.read("guide/y.md")).toBe("y\n");
    ok(s.script("conflict-map.ts"), 0);
    combineConfig();
    const r = check();
    expect(r.stdout).not.toContain("guide/y.md");
    ok(r, 0);
  });

  it("a merge driver only info/attributes selects does not make its result automatic", () => {
    s.git("merge", "--abort");
    s.git("config", "merge.keepours.driver", "true");
    branchGuide();
    s.write(".git/info/attributes", "*.md merge=keepours\n");
    mergeExpectingNoAutomaticGuide();
  });
});
