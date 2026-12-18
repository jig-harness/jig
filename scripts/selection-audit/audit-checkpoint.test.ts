import { describe, expect, test } from "bun:test";
import type { GhTransport } from "../../modules/M10-environments-deploy/reference/external-preconditions/deadline.ts";
import { previousNightlyHead } from "./audit.ts";
import { fileAtRevision, REPO_ROOT } from "./compare.ts";

describe("nightly checkpoint bootstrap", () => {
  test("previousNightlyHead anchors at the first run from before the audit existed", () => {
    const auditJobs = (conclusion: string) => ({
      jobs: [
        {
          name: "report",
          status: "completed",
          conclusion,
          steps: [
            {
              name: "Audit narrowed selection and replay recent PRs weekly",
              conclusion,
            },
          ],
        },
      ],
      total_count: 1,
    });
    const json = (value: unknown) => ({
      ok: true as const,
      stdout: JSON.stringify(value),
      stderr: "",
    });
    const jobReads: number[] = [];
    const makeApi =
      (runs: unknown[], jobsFor: (id: number) => unknown): GhTransport =>
      (args) => {
        const url = args[0] ?? "";
        if (url.includes("nightly.yml/runs"))
          return json({ total_count: runs.length, workflow_runs: runs });
        const id = Number(/runs\/([0-9]+)\/jobs/.exec(url)?.[1]);
        jobReads.push(id);
        return json(jobsFor(id));
      };
    const completed = (id: number) => ({
      id,
      status: "completed",
      head_sha: `head-${id}`,
    });

    // The first night after rollout: sixty-odd older runs, none with an
    // audit step. The walk reads one run, not all of them.
    const legacy = Array.from({ length: 61 }, (_, i) => completed(100 - i));
    const firstNight = makeApi(legacy, () => ({ jobs: [], total_count: 0 }));
    expect(
      previousNightlyHead(
        "example/repo",
        "101",
        firstNight,
        30_000,
        () => true,
      ),
    ).toEqual({ complete: true });
    expect(jobReads).toEqual([100]);

    // The night after: the first night's verified audit is the checkpoint.
    jobReads.length = 0;
    const secondNight = makeApi([completed(101), ...legacy], (id) =>
      id === 101 ? auditJobs("success") : { jobs: [], total_count: 0 },
    );
    expect(
      previousNightlyHead(
        "example/repo",
        "102",
        secondNight,
        30_000,
        () => true,
      ),
    ).toEqual({ head: "head-101", complete: true });
    expect(jobReads).toEqual([101]);

    // A run after rollout that audited nothing (cancelled before its report
    // job) or whose audit was unverified is never an anchor: the walk goes
    // on to the run from before the audit existed, and returns no head.
    jobReads.length = 0;
    const mixed = makeApi([completed(103), completed(102), ...legacy], (id) =>
      id === 102 ? auditJobs("failure") : { jobs: [], total_count: 0 },
    );
    expect(
      previousNightlyHead(
        "example/repo",
        "104",
        mixed,
        30_000,
        (sha) => sha !== "head-103",
      ),
    ).toEqual({ complete: true });
    expect(jobReads).toEqual([103, 102, 100]);

    // Without a readable workflow at the run's head nothing is taken for
    // pre-rollout, so the whole listing is still walked.
    jobReads.length = 0;
    expect(
      previousNightlyHead(
        "example/repo",
        "101",
        firstNight,
        30_000,
        () => false,
      ),
    ).toEqual({ complete: true });
    expect(jobReads).toHaveLength(61);
  });

  test("the default anchor check reads the nightly workflow at the run's head", () => {
    const api: GhTransport = (args) =>
      (args[0] ?? "").includes("nightly.yml/runs")
        ? {
            ok: true,
            stdout: JSON.stringify({
              workflow_runs: [
                { id: 8, status: "completed", head_sha: "not-a-revision" },
              ],
            }),
            stderr: "",
          }
        : {
            ok: true,
            stdout: JSON.stringify({ jobs: [], total_count: 0 }),
            stderr: "",
          };
    // An unreadable revision is not pre-rollout: the run counts as unaudited
    // and the listing ends without a checkpoint only because it is exhausted.
    expect(previousNightlyHead("example/repo", "9", api)).toEqual({
      complete: true,
    });
    expect(fileAtRevision(REPO_ROOT, "not-a-revision", "package.json")).toBe(
      undefined,
    );
    expect(
      fileAtRevision(REPO_ROOT, "HEAD", ".github/workflows/nightly.yml"),
    ).toContain("Audit narrowed selection");
  });
});
