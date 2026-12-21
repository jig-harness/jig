import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { GhTransport } from "../../modules/M10-environments-deploy/reference/external-preconditions/deadline.ts";
import {
  gitPredatesAudit as gitPredatesAuditAt,
  previousNightlyHead,
} from "./audit.ts";
import {
  cleanupTemporary,
  gitRun,
  tempDir,
  writeFiles,
} from "./audit-fixtures.ts";
import { pathExistsAtRevision, REPO_ROOT } from "./compare.ts";

afterAll(cleanupTemporary);

const STEP = "Audit narrowed selection and replay recent PRs weekly";
const auditJobs = (conclusion: string) => ({
  jobs: [
    {
      id: 1,
      name: "report",
      status: "completed",
      conclusion,
      steps: [{ name: STEP, conclusion }],
    },
  ],
  total_count: 1,
});
const noJobs = { jobs: [], total_count: 0 };
const json = (value: unknown) => ({
  ok: true as const,
  stdout: JSON.stringify(value),
  stderr: "",
});
const completed = (id: number) => ({
  id,
  status: "completed",
  head_sha: `head-${id}`,
});

/** A transport serving `runs` and, per run id, the job listing `jobsFor` names. */
function makeApi(
  runs: unknown[],
  jobsFor: (id: number) => unknown,
  reads: number[] = [],
  total: number | undefined = runs.length,
): GhTransport {
  return (args) => {
    const url = args[0] ?? "";
    if (url.includes("nightly.yml/runs"))
      return json({
        ...(total !== undefined ? { total_count: total } : {}),
        workflow_runs: runs,
      });
    const id = Number(/runs\/([0-9]+)\/jobs/.exec(url)?.[1]);
    reads.push(id);
    return json(jobsFor(id));
  };
}

describe("nightly checkpoint bootstrap", () => {
  test("the first night after rollout reads one run and takes it as the boundary", () => {
    const reads: number[] = [];
    const legacy = Array.from({ length: 61 }, (_, i) => completed(100 - i));
    const api = makeApi(legacy, () => noJobs, reads);
    expect(
      previousNightlyHead("example/repo", "101", api, 30_000, () => true),
    ).toEqual({ head: "head-100", complete: true });
    expect(reads).toEqual([100]);

    // The night after: the first night's verified audit is the checkpoint.
    reads.length = 0;
    const next = makeApi(
      [completed(101), ...legacy],
      (id) => (id === 101 ? auditJobs("success") : noJobs),
      reads,
    );
    expect(
      previousNightlyHead("example/repo", "102", next, 30_000, () => true),
    ).toEqual({ head: "head-101", complete: true });
    expect(reads).toEqual([101]);
  });

  test("missed or unverified nights after rollout still end at the pre-audit run's head", () => {
    const reads: number[] = [];
    const legacy = Array.from({ length: 61 }, (_, i) => completed(100 - i));
    const api = makeApi(
      [completed(103), completed(102), ...legacy],
      (id) => (id === 102 ? auditJobs("failure") : noJobs),
      reads,
    );
    // Runs 103 (cancelled) and 102 (unverified) are never anchors, and the
    // commits they left unaudited stay inside the window: its base is the
    // newest run from before the audit existed, not a time bound.
    expect(
      previousNightlyHead(
        "example/repo",
        "104",
        api,
        30_000,
        (sha) => sha !== "head-103",
      ),
    ).toEqual({ head: "head-100", complete: true });
    expect(reads).toEqual([103, 102, 100]);

    // Without a readable workflow at the run's head nothing is taken for
    // pre-rollout, so the whole listing is walked and gives no boundary.
    reads.length = 0;
    expect(
      previousNightlyHead(
        "example/repo",
        "101",
        makeApi(legacy, () => noJobs, reads),
        30_000,
        () => false,
      ),
    ).toEqual({ complete: true });
    expect(reads).toHaveLength(61);
  });

  test("an unreadable step list is not evidence that no audit ran", () => {
    for (const steps of [
      [null],
      {},
      [{ conclusion: "success" }],
      "x",
      undefined,
    ]) {
      const reads: number[] = [];
      const api = makeApi(
        [completed(8)],
        () => ({
          jobs: [
            {
              id: 1,
              name: "report",
              status: "completed",
              conclusion: "success",
              ...(steps === undefined ? {} : { steps }),
            },
          ],
          total_count: 1,
        }),
        reads,
      );
      expect(
        previousNightlyHead("example/repo", "9", api, 30_000, () => true),
      ).toEqual({
        complete: false,
        reason: "the audit outcome of nightly run 8 could not be read",
      });
    }
  });

  test("a job listing with the audit step present but not successful is unverified", () => {
    const api = makeApi([completed(8), completed(7)], (id) =>
      id === 8 ? auditJobs("failure") : auditJobs("success"),
    );
    expect(
      previousNightlyHead("example/repo", "9", api, 30_000, () => true),
    ).toEqual({ head: "head-7", complete: true });
  });

  test("a read of the workflow that outlives the deadline is incomplete, not pre-rollout", () => {
    const timeouts: number[] = [];
    const api = makeApi([completed(8)], () => noJobs);
    const result = previousNightlyHead(
      "example/repo",
      "9",
      api,
      30_000,
      (_sha, timeoutMs) => {
        timeouts.push(timeoutMs);
        return true;
      },
    );
    expect(result).toEqual({ head: "head-8", complete: true });
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]).toBeGreaterThan(0);
    expect(timeouts[0]).toBeLessThanOrEqual(30_000);
    const expired = previousNightlyHead("example/repo", "9", api, 5, () => {
      const until = performance.now() + 20;
      while (performance.now() < until);
      return true;
    });
    expect(expired.complete).toBe(false);
    expect(expired.head).toBeUndefined();
  });

  test("a short page that contradicts the reported total is incomplete", () => {
    const runs = Array.from({ length: 10 }, (_, i) => completed(50 - i));
    const api = makeApi(runs, () => auditJobs("failure"), [], 150);
    expect(
      previousNightlyHead("example/repo", "99", api, 30_000, () => false),
    ).toEqual({
      complete: false,
      reason: "the previous nightly runs ended at 10 of 150",
    });
    // A total that matches the entries read is a complete listing.
    expect(
      previousNightlyHead(
        "example/repo",
        "99",
        makeApi(runs, () => auditJobs("failure"), [], 10),
        30_000,
        () => false,
      ),
    ).toEqual({ complete: true });
  });
});

describe("the default pre-audit check", () => {
  /** A repository whose audit script appears in its second commit; returns the shas. */
  function history(root: string): {
    legacy: string;
    audited: string;
    invoked: string;
  } {
    gitRun(root, ["init", "-q", "-b", "main"]);
    const commit = (name: string, files: Record<string, string>) => {
      writeFiles(root, files);
      gitRun(root, ["add", "-A"]);
      gitRun(root, ["commit", "-q", "-m", name]);
      return gitRun(root, ["rev-parse", "HEAD"]);
    };
    const script = "scripts/selection-audit/audit.ts";
    return {
      // A workflow comment naming the script is not the script.
      legacy: commit("legacy", {
        ".github/workflows/nightly.yml": `# bun ${script}\njobs: {}\n`,
      }),
      audited: commit("audited", { [script]: "export {};\n" }),
      // A workflow that reaches the script through a package script, a form
      // no text search for the path would recognise, still has the script.
      invoked: commit("invoked", {
        ".github/workflows/nightly.yml": "run: bun run audit:nightly\n",
      }),
    };
  }

  test("pre-audit and later runs are told apart in the checkout the window reads", () => {
    const root = tempDir("jig-checkpoint-repo-");
    const sha = history(root);
    const reads: number[] = [];
    const api = makeApi(
      [completed(30), completed(20), completed(10)].map((run, i) => ({
        ...run,
        head_sha: [sha.invoked, sha.audited, sha.legacy][i],
      })),
      () => noJobs,
      reads,
    );
    // Runs 30 and 20 listed no audit step but the script exists at their
    // heads, so they are unverified; run 10 predates the script, and its head
    // is the boundary. A classifier that answered yes to anything would stop
    // at run 30, and one that answered no would find no boundary at all.
    expect(
      previousNightlyHead(
        "example/repo",
        "40",
        api,
        30_000,
        gitPredatesAuditAt(root),
      ),
    ).toEqual({ head: sha.legacy, complete: true });
    expect(reads).toEqual([30, 20, 10]);

    // Another checkout has none of these revisions, so the same walk finds no
    // pre-audit run and never takes an unreadable revision for one.
    reads.length = 0;
    expect(
      previousNightlyHead(
        "example/repo",
        "40",
        api,
        30_000,
        gitPredatesAuditAt(tempDir("jig-checkpoint-empty-")),
      ),
    ).toEqual({ complete: true });
    expect(reads).toEqual([30, 20, 10]);
  });

  test("a commit whose tree cannot be read is unknown, not absent", () => {
    const root = tempDir("jig-checkpoint-broken-");
    const sha = history(root);
    const tree = gitRun(root, ["rev-parse", `${sha.audited}^{tree}`]);
    rmSync(join(root, ".git", "objects", tree.slice(0, 2), tree.slice(2)));
    const script = "scripts/selection-audit/audit.ts";
    expect(pathExistsAtRevision(root, sha.audited, script)).toBe(undefined);
    expect(pathExistsAtRevision(root, sha.legacy, script)).toBe(false);
    expect(gitPredatesAuditAt(root)(sha.audited, 10_000)).toBe(false);
  });

  test("a revision or path that cannot be read is unknown, not absent", () => {
    expect(
      pathExistsAtRevision(REPO_ROOT, "not-a-revision", "package.json"),
    ).toBe(undefined);
    expect(pathExistsAtRevision(REPO_ROOT, "HEAD", "package.json")).toBe(true);
    expect(pathExistsAtRevision(REPO_ROOT, "HEAD", "no/such/file.ts")).toBe(
      false,
    );
    expect(
      pathExistsAtRevision(
        REPO_ROOT,
        "HEAD",
        "scripts/selection-audit/audit.ts",
      ),
    ).toBe(true);
  });

  // Each row lists the clock readings: the deadline is set at the first, the
  // remaining budget read at the second and checked again at the third.
  const VERIFIED = "0123456789abcdef0123456789abcdef01234567";
  const REV_PARSE = "rev-parse --verify --quiet HEAD^{commit}";
  const LS_TREE = `ls-tree --name-only ${VERIFIED} -- package.json`;
  const exited = (stdout: string) =>
    ({
      exitCode: 0,
      stdout: Buffer.from(stdout),
    }) as ReturnType<typeof Bun.spawnSync>;
  test.each([
    {
      name: "a quarter of the budget left",
      clock: [0, 75.5, 75.5],
      calls: [
        [REV_PARSE, 100],
        [LS_TREE, 24],
      ],
      found: true,
    },
    {
      name: "exactly 1 ms left",
      clock: [0, 99, 99],
      calls: [
        [REV_PARSE, 100],
        [LS_TREE, 1],
      ],
      found: true,
    },
    {
      name: "less than 1 ms left",
      clock: [0, 99.5],
      calls: [[REV_PARSE, 100]],
      found: undefined,
    },
    {
      name: "no budget left",
      clock: [0, 100],
      calls: [[REV_PARSE, 100]],
      found: undefined,
    },
    {
      name: "a tree read that returns after the deadline",
      clock: [0, 75.5, 100.5],
      calls: [
        [REV_PARSE, 100],
        [LS_TREE, 24],
      ],
      found: undefined,
    },
    {
      name: "a tree read that times out",
      clock: [0, 75.5, 75.5],
      calls: [
        [REV_PARSE, 100],
        [LS_TREE, 24],
      ],
      treeTimesOut: true,
      found: undefined,
    },
  ])(
    "both Git reads share a timeout: $name",
    ({ clock: readings, calls, treeTimesOut, found }) => {
      const clock = spyOn(performance, "now");
      for (const reading of readings) clock.mockReturnValueOnce(reading);
      clock.mockImplementation(() => {
        throw new Error("the clock was read more often than expected");
      });
      const spawn = spyOn(Bun, "spawnSync").mockImplementation(((
        argv: string[],
      ) => {
        if (argv[3] === "rev-parse") return exited(`${VERIFIED}\n`);
        if (treeTimesOut)
          return {
            exitCode: null,
            exitedDueToTimeout: true,
            stdout: Buffer.from(""),
          } as unknown as ReturnType<typeof Bun.spawnSync>;
        return exited("package.json\n");
      }) as unknown as typeof Bun.spawnSync);
      try {
        const result = pathExistsAtRevision(
          REPO_ROOT,
          "HEAD",
          "package.json",
          100,
        );
        expect(
          spawn.mock.calls.map(([argv, options]) => [
            (argv as string[]).slice(3).join(" "),
            options?.timeout,
          ]),
        ).toEqual(calls.map((call) => [...call]));
        expect(result).toBe(found);
      } finally {
        spawn.mockRestore();
        clock.mockRestore();
      }
    },
  );

  test.each([Number.NaN, Number.POSITIVE_INFINITY])(
    "a timeout of %p reads nothing",
    (timeoutMs) => {
      const spawn = spyOn(Bun, "spawnSync");
      try {
        expect(
          pathExistsAtRevision(REPO_ROOT, "HEAD", "package.json", timeoutMs),
        ).toBe(undefined);
        expect(spawn).not.toHaveBeenCalled();
      } finally {
        spawn.mockRestore();
      }
    },
  );
});
