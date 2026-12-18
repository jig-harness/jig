import { afterAll, describe, expect, test } from "bun:test";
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
import { fileAtRevision, REPO_ROOT } from "./compare.ts";

afterAll(cleanupTemporary);

const STEP = "Audit narrowed selection and replay recent PRs weekly";
const auditJobs = (conclusion: string) => ({
  jobs: [
    {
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
  const workflow = (body: string) =>
    `name: Nightly\njobs:\n  report:\n    steps:\n${body}`;
  const withAudit = (label: string) =>
    workflow(
      `      - name: ${label}\n        run: bun scripts/selection-audit/audit.ts --mode nightly\n`,
    );

  /** A repository whose nightly workflow changes per commit; returns the shas. */
  function history(root: string): {
    legacy: string;
    audited: string;
    renamed: string;
  } {
    gitRun(root, ["init", "-q", "-b", "main"]);
    const commit = (name: string, body: string) => {
      writeFiles(root, { ".github/workflows/nightly.yml": body });
      gitRun(root, ["add", "-A"]);
      gitRun(root, ["commit", "-q", "-m", name]);
      return gitRun(root, ["rev-parse", "HEAD"]);
    };
    return {
      // A comment naming the command is not an audit step.
      legacy: commit(
        "legacy",
        workflow(
          "      # run bun scripts/selection-audit/audit.ts later\n      - run: echo report\n",
        ),
      ),
      audited: commit("audited", withAudit("Audit narrowed selection")),
      // The same command under another display name still audits.
      renamed: commit("renamed", withAudit("Selection audit")),
    };
  }

  test("pre-rollout and post-rollout runs are told apart in the checkout the window reads", () => {
    const root = tempDir("jig-checkpoint-repo-");
    const sha = history(root);
    const reads: number[] = [];
    const api = makeApi(
      [completed(30), completed(20), completed(10)].map((run, i) => ({
        ...run,
        head_sha: [sha.renamed, sha.audited, sha.legacy][i],
      })),
      () => noJobs,
      reads,
    );
    // Runs 30 and 20 listed no audit step but their workflows run the audit
    // command, so they are unverified; run 10 predates it, and its head is
    // the boundary. An unreadable first entry would end the walk wrongly if
    // the check said yes to anything.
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

    // The jig checkout has no such revisions, so the same walk finds no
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

  test("the nightly workflow in this repository runs the audit command", () => {
    expect(fileAtRevision(REPO_ROOT, "not-a-revision", "package.json")).toBe(
      undefined,
    );
    expect(
      fileAtRevision(REPO_ROOT, "HEAD", ".github/workflows/nightly.yml"),
    ).toContain("selection-audit/audit.ts");
  });
});
