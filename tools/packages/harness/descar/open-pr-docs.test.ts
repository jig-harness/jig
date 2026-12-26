import { describe, expect, it } from "bun:test";
import { join } from "node:path";
import {
  CensusError,
  docsPrefix,
  openPrDocs,
  PR_LIST_LIMIT,
  type RunResult,
  type Runner,
} from "../../../../packages/harness/src/skills/descar/open-pr-docs.ts";

const ok = (stdout: string): RunResult => ({ status: 0, stdout, stderr: "" });
const err = (stderr: string): RunResult => ({ status: 1, stdout: "", stderr });

function runner(opts: {
  branch?: RunResult;
  view?: RunResult;
  list?: RunResult;
  top?: RunResult;
  api?: RunResult;
  /** What the pull request says after its pages were read. */
  now?: RunResult;
  /** The base branch's commit, one answer a read. */
  tips?: RunResult[];
}): Runner & { calls: string[]; timeouts: (number | undefined)[] } {
  const calls: string[] = [];
  const timeouts: (number | undefined)[] = [];
  const fn = ((command: string, args: string[], timeoutMs?: number) => {
    timeouts.push(timeoutMs);
    calls.push(`${command} ${args.slice(0, 2).join(" ")}`);
    if (args[0] === "api") {
      calls.push(args.join(" "));
      if (args.join(" ").includes("/git/ref/heads/"))
        return opts.tips?.shift() ?? ok("base-1\n");
      if (!args.includes("--paginate")) return opts.now ?? unchanged(opts.list);
      return opts.api ?? err("unexpected gh api call");
    }
    if (command === "git" && args[0] === "rev-parse")
      return opts.top ?? ok(`${process.cwd()}\n`);
    if (command === "git") return opts.branch ?? ok("feature/x\n");
    if (args[1] === "view") return opts.view ?? ok("7\n");
    return opts.list ?? ok("[]");
  }) as Runner & { calls: string[]; timeouts: (number | undefined)[] };
  fn.calls = calls;
  fn.timeouts = timeouts;
  return fn;
}

/** #3 as `list` named it: nothing changed while it was read. */
function unchanged(list?: RunResult): RunResult {
  const [first] = JSON.parse(list?.stdout ?? "[]");
  return ok(`${JSON.stringify(["head-3", "main", first.changedFiles])}\n`);
}

const pr = (number: number, paths: string[], changedFiles = paths.length) => ({
  number,
  url: `https://github.com/octo/repo/pull/${number}`,
  changedFiles,
  headRefOid: `head-${number}`,
  baseRefName: "main",
  files: paths.map((path) => ({ path })),
});

const state = (head: string, base: string, files: number) =>
  ok(`${JSON.stringify([head, base, files])}\n`);

describe("open-pr-docs", () => {
  it("lists docs paths changed by other pull requests, unique and sorted", () => {
    const list = ok(
      JSON.stringify([
        pr(3, ["docs/b.md", "src/a.ts", "docs/a.md"]),
        pr(4, ["docs/a.md"]),
      ]),
    );
    expect(openPrDocs("docs", runner({ list }))).toEqual([
      "docs/a.md",
      "docs/b.md",
    ]);
  });

  it("leaves out the current pull request's own documents", () => {
    const list = ok(
      JSON.stringify([pr(7, ["docs/mine.md"]), pr(3, ["docs/theirs.md"])]),
    );
    expect(openPrDocs("docs", runner({ list }))).toEqual(["docs/theirs.md"]);
  });

  it("treats a branch without a pull request as having none", () => {
    const view = err('no pull requests found for branch "feature/x"');
    const list = ok(JSON.stringify([pr(7, ["docs/a.md"])]));
    expect(openPrDocs("docs", runner({ view, list }))).toEqual(["docs/a.md"]);
  });

  it("aborts on any other failure to resolve the current pull request", () => {
    expect(() => openPrDocs("docs", runner({ view: err("HTTP 401") }))).toThrow(
      CensusError,
    );
  });

  it("counts every pull request as another one in detached HEAD", () => {
    const r = runner({
      branch: ok("\n"),
      list: ok(JSON.stringify([pr(7, ["docs/a.md"])])),
    });
    expect(openPrDocs("docs", r)).toEqual(["docs/a.md"]);
    expect(r.calls.some((call) => call.startsWith("gh pr view"))).toBe(false);
  });

  it("aborts when the open pull requests cannot be listed", () => {
    expect(() =>
      openPrDocs(
        "docs",
        runner({ list: { status: null, stdout: "", stderr: "" } }),
      ),
    ).toThrow(/could not list open pull requests/);
  });

  const source = Array.from({ length: 100 }, (_, i) => `src/${i}.ts`);
  const cut = (changedFiles: number) =>
    ok(JSON.stringify([pr(3, source, changedFiles)]));
  const pages = (paths: string[]) =>
    ok(paths.map((p) => `${JSON.stringify(p)}\n`).join(""));

  it("reads a large pull request's full file list, paged", () => {
    const api = pages([...source, "docs/past-the-first-page.md"]);
    const r = runner({ list: cut(101), api });
    expect(openPrDocs("docs", r)).toEqual(["docs/past-the-first-page.md"]);
    expect(r.calls).toContain(
      "api --hostname github.com --paginate repos/octo/repo/pulls/3/files?per_page=100 --jq .[].filename | @json",
    );
    // Only the paged read gets longer than the runner's default.
    expect(r.timeouts.filter((ms) => ms !== undefined)).toEqual([180_000]);
  });

  it("keeps a file name with a line break as one file", () => {
    const api = pages([...source, "docs/a\nb.md"]);
    expect(openPrDocs("docs", runner({ list: cut(101), api }))).toEqual([
      "docs/a\nb.md",
    ]);
    const short = runner({ list: cut(102), api });
    expect(() => openPrDocs("docs", short)).toThrow(/101 of 102/);
  });

  it("goes on when a large pull request touches no document", () => {
    const list = ok(JSON.stringify([pr(3, source, 101), pr(4, ["docs/a.md"])]));
    const api = pages([...source, "src/last.ts"]);
    expect(openPrDocs("docs", runner({ list, api }))).toEqual(["docs/a.md"]);
  });

  it("counts a name that the list repeats once", () => {
    const r = runner({ list: cut(101), api: pages([...source, "src/0.ts"]) });
    expect(() => openPrDocs("docs", r)).toThrow(/#3.*listed 100 of 101/);
  });

  it("aborts, saying what to do, when the full list stays incomplete", () => {
    const r = runner({ list: cut(3001), api: pages(source) });
    expect(() => openPrDocs("docs", r)).toThrow(
      /#3.*100 of 3001.*incomplete census.*3000.*close.*split/,
    );
  });

  it("aborts when the full file list cannot be read", () => {
    const r = runner({ list: cut(101), api: err("HTTP 502") });
    expect(() => openPrDocs("docs", r)).toThrow(/#3.*HTTP 502/);
  });

  it.each([
    ["is pushed to", state("head-new", "main", 101)],
    ["is retargeted", state("head-3", "other", 101)],
    ["gains a file", state("head-3", "main", 102)],
    ["cannot be read again", err("HTTP 502")],
  ])("aborts when a large pull request %s while it is read", (_, now) => {
    const api = pages([...source, "src/last.ts"]);
    const r = runner({ list: cut(101), api, now });
    expect(() => openPrDocs("docs", r)).toThrow(/#3.*incomplete census/);
  });

  it.each([
    ["moves", [ok("base-1\n"), ok("base-2\n")]],
    ["cannot be read first", [err("HTTP 502"), ok("base-1\n")]],
    ["cannot be read again", [ok("base-1\n"), err("HTTP 502")]],
    [
      "is held back by a rate limit",
      [err("gh: API rate limit exceeded for installation (HTTP 403)")],
    ],
  ])("aborts when the base branch %s while the list is read", (_, tips) => {
    const api = pages([...source, "src/last.ts"]);
    const r = runner({ list: cut(101), api, tips });
    expect(() => openPrDocs("docs", r)).toThrow(/#3.*incomplete census/);
    expect(r.calls).toContain(
      "api --hostname github.com repos/octo/repo/git/ref/heads/main --jq .object.sha",
    );
  });

  const refusals = [
    ["Not Found (HTTP 404)", err("gh: Not Found (HTTP 404)")],
    [
      "Resource not accessible (HTTP 403)",
      err("gh: Resource not accessible by integration (HTTP 403)"),
    ],
  ] as const;

  it.each(refusals)(
    "goes on, saying so, when GitHub refuses the base branch: %s",
    (_, refusal) => {
      const api = pages([...source, "docs/past-the-first-page.md"]);
      const r = runner({ list: cut(101), api, tips: [refusal] });
      const notes: string[] = [];
      expect(openPrDocs("docs", r, process.cwd(), notes)).toEqual([
        "docs/past-the-first-page.md",
      ]);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatch(
        /#3.*base branch main.*could not be checked.*Contents read on octo\/repo/,
      );
      // Refused once, it is not asked again.
      expect(
        r.calls.filter((call) => call.includes("/git/ref/heads/")),
      ).toEqual([
        "api --hostname github.com repos/octo/repo/git/ref/heads/main --jq .object.sha",
      ]);
    },
  );

  it.each(refusals)(
    "still aborts on a change it sees when the base branch is refused: %s",
    (_, refusal) => {
      const api = pages([...source, "src/last.ts"]);
      for (const now of [
        state("head-new", "main", 101),
        state("head-3", "other", 101),
        state("head-3", "main", 102),
        err("HTTP 502"),
      ]) {
        const r = runner({ list: cut(101), api, now, tips: [refusal] });
        expect(() => openPrDocs("docs", r, process.cwd(), [])).toThrow(
          /#3.*incomplete census/,
        );
      }
    },
  );

  it.each(refusals)(
    "goes on, saying so, when GitHub refuses the base branch after the pages: %s",
    (_, refusal) => {
      const api = pages([...source, "docs/past-the-first-page.md"]);
      const r = runner({
        list: cut(101),
        api,
        tips: [ok("base-1\n"), refusal],
      });
      const notes: string[] = [];
      expect(openPrDocs("docs", r, process.cwd(), notes)).toEqual([
        "docs/past-the-first-page.md",
      ]);
      expect(notes).toHaveLength(1);
      expect(notes[0]).toMatch(
        /#3.*base branch main.*could not be checked.*Contents read on octo\/repo/,
      );
      const pushed = runner({
        list: cut(101),
        api,
        now: state("head-new", "main", 101),
        tips: [ok("base-1\n"), refusal],
      });
      expect(() => openPrDocs("docs", pushed, process.cwd(), [])).toThrow(
        /#3.*incomplete census/,
      );
    },
  );

  it("notes nothing when the base branch could be checked", () => {
    const api = pages([...source, "docs/past-the-first-page.md"]);
    const notes: string[] = [];
    openPrDocs("docs", runner({ list: cut(101), api }), process.cwd(), notes);
    expect(notes).toEqual([]);
  });

  it("aborts when a large pull request carries no usable address", () => {
    const { url: _, ...entry } = pr(3, source, 101);
    const r = runner({ list: ok(JSON.stringify([entry])) });
    expect(() => openPrDocs("docs", r)).toThrow(/#3.*address/);
  });

  it("does not abort when only the current pull request is truncated", () => {
    const list = ok(
      JSON.stringify([pr(7, ["docs/a.md"], 150), pr(3, ["docs/b.md"])]),
    );
    const r = runner({ list });
    expect(openPrDocs("docs", r)).toEqual(["docs/b.md"]);
    expect(r.calls.some((call) => call.startsWith("api "))).toBe(false);
  });

  it("aborts when the open pull request list reaches the limit", () => {
    const prs = Array.from({ length: PR_LIST_LIMIT }, (_, i) =>
      pr(i + 100, ["src/a.ts"]),
    );
    expect(() =>
      openPrDocs("docs", runner({ list: ok(JSON.stringify(prs)) })),
    ).toThrow(/incomplete census/);
  });

  it("aborts on output it cannot parse", () => {
    expect(() => openPrDocs("docs", runner({ list: ok("not json") }))).toThrow(
      CensusError,
    );
  });

  it("honours another docs root", () => {
    const list = ok(JSON.stringify([pr(3, ["doc/a.md", "docs/b.md"])]));
    expect(openPrDocs("doc/", runner({ list }))).toEqual(["doc/a.md"]);
  });

  it("aborts on a parseable entry without a valid file count", () => {
    for (const entry of [
      { number: 3, files: [] },
      { number: 3, changedFiles: null, files: [] },
      { number: 3, changedFiles: -1, files: [] },
      { number: 3, changedFiles: 1.5, files: [{ path: "docs/a.md" }] },
    ]) {
      const list = ok(JSON.stringify([entry]));
      expect(() => openPrDocs("docs", runner({ list }))).toThrow(/malformed/);
    }
  });

  it("aborts on a parseable entry without an integer number or string paths", () => {
    for (const entry of [
      { changedFiles: 0, files: [] },
      { number: "3", changedFiles: 0, files: [] },
      { number: 3, changedFiles: 1, files: [{ path: 4 }] },
      { number: 3, changedFiles: 1, files: [{}] },
      { number: 3, changedFiles: 1, files: "docs/a.md" },
      null,
    ]) {
      const list = ok(JSON.stringify([entry]));
      expect(() => openPrDocs("docs", runner({ list }))).toThrow(/malformed/);
    }
  });

  it("aborts when the repository root cannot be found", () => {
    expect(() =>
      openPrDocs("docs", runner({ top: err("not a git repository") })),
    ).toThrow(/repository root/);
  });

  it("matches gh's repository-relative paths for a ./ docs root", () => {
    const list = ok(JSON.stringify([pr(3, ["docs/a.md", "src/b.ts"])]));
    expect(openPrDocs("./docs", runner({ list }))).toEqual(["docs/a.md"]);
  });
});

describe("docsPrefix", () => {
  const top = "/repo";
  it("normalizes relative roots to a repository-relative prefix", () => {
    expect(docsPrefix("docs", top, top)).toBe("docs/");
    expect(docsPrefix("./docs", top, top)).toBe("docs/");
    expect(docsPrefix("docs/", top, top)).toBe("docs/");
    expect(docsPrefix("docs//guides/", top, top)).toBe("docs/guides/");
    expect(docsPrefix("docs\\guides", top, top)).toBe("docs/guides/");
  });

  it("resolves a relative root against the working directory", () => {
    expect(docsPrefix("guides", top, join(top, "docs"))).toBe("docs/guides/");
  });

  it("accepts an absolute root inside the repository", () => {
    expect(docsPrefix(join(top, "docs"), top, "/elsewhere")).toBe("docs/");
  });

  it("treats the repository root as the whole repository", () => {
    expect(docsPrefix(".", top, top)).toBe("");
    expect(docsPrefix("", top, top)).toBe("");
    expect(docsPrefix(top, top, top)).toBe("");
  });

  it("rejects a root outside the repository", () => {
    for (const dir of ["..", "../docs", "/other/docs", "/repository"])
      expect(() => docsPrefix(dir, top, top)).toThrow(/outside the repository/);
  });
});
