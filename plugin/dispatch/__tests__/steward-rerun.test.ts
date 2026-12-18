/**
 * The steward's `rerun-checks` record: the tick re-runs a failed run's
 * failed jobs only on the forge's evidence that the failure passes, only on
 * the pull request's head, and only once per run.
 */
import { describe, expect, test } from "bun:test";
import { checkedRecords } from "../../shared/records/steward-record-check.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failedBy } from "../../shared/outbound/failure.ts";
import { failed, ok } from "../../shared/outcome.ts";
import { closeStateDb } from "../lib/state.ts";
import { workflowRunReading } from "../lib/steward-rerun-apply.ts";
import {
  applyRerunChecks,
  historyPasses,
  rerunAnnouncement,
  type RerunForge,
  stewardReranRun,
} from "../lib/steward-rerun.ts";
import type {
  CommitChecks,
  PullRequestChecks,
} from "../lib/steward-evidence-forge.ts";
import {
  keepStewardRun,
  stewardRecords,
  submitStewardRecords,
  type StewardDigest,
} from "../lib/steward.ts";

const REPO = "example/repo";
const PR = 7;
const RUN = 101;
const HEAD = "a".repeat(40);
const NOW = 1_800_000_000_000;
const runUrl = (run: number) =>
  `https://github.com/${REPO}/actions/runs/${run}/job/1`;

/** The pull request's check history: `test` failed in run 101 on the head, with `base` as its base conclusions and `head` as its other head runs. */
function history(
  base: Array<string | null>,
  head: Array<{ conclusion: string; run: number }> = [],
): PullRequestChecks {
  const test = {
    name: "test",
    source: "check:15368",
    head: [
      { conclusion: "failure", url: runUrl(RUN) },
      ...head.map((h) => ({ conclusion: h.conclusion, url: runUrl(h.run) })),
    ],
    base: base.map((conclusion) => ({ conclusion })),
  };
  return {
    pr: PR,
    head: HEAD,
    base: "b".repeat(40),
    recentLimit: 100,
    truncated: false,
    failing: [test],
    failures: [test],
  };
}

const releaseHistory = (run = RUN): CommitChecks => ({
  ...history([], [{ conclusion: "success", run: run + 1 }]),
  base: null,
});

const CODE_LOG = [
  "test\tRun tests\t2026-11-08T10:12:10.0000000Z src/a.test.ts:3:7 expected 1 to be 2",
  "test\tRun tests\t2026-11-08T10:12:11.0000000Z ##[error]Process completed with exit code 1.",
].join("\n");
const RUNNER_LOST_LOG =
  "test\tRun tests\t2026-11-08T10:12:10.0000000Z ##[error]The runner has received a shutdown signal.";

interface Calls {
  reads: string[];
  reruns: number[];
  comments: string[];
}

function fakeForge(
  checks: CommitChecks,
  options: {
    log?: string;
    head?: string;
    conclusion?: string;
    rerun?: "ok" | "refused" | "sent" | "unauthorized";
    attempt?: number;
  } = {},
): { forge: RerunForge; calls: Calls } {
  const calls: Calls = { reads: [], reruns: [], comments: [] };
  const forge: RerunForge = {
    async run(id) {
      calls.reads.push(`run ${id}`);
      return ok({
        id,
        head: options.head ?? HEAD,
        status: "completed",
        conclusion: options.conclusion ?? "failure",
        attempt: options.attempt ?? 1,
        url: `https://github.com/${REPO}/actions/runs/${id}`,
        failedJobs: ["test"],
      });
    },
    async history() {
      calls.reads.push("history");
      return ok(checks);
    },
    async log(id) {
      calls.reads.push(`log ${id}`);
      return ok(options.log ?? CODE_LOG);
    },
    async rerun(id) {
      calls.reruns.push(id);
      switch (options.rerun) {
        case "refused":
          return failed("refused", "gh api exited 1: HTTP 502");
        case "sent":
          return failedBy("refused", {
            code: "unreachable",
            reason: "gh api timed out",
            sent: true,
          });
        case "unauthorized":
          return failedBy("refused", {
            code: "unauthorized",
            reason: "gh api exited 1: HTTP 403",
          });
        default:
          return ok(undefined);
      }
    },
    async comment(body) {
      calls.comments.push(body);
      return ok(undefined);
    },
  };
  return { forge, calls };
}

/** Keep a pull request or release digest and submit its rerun proposal. */
function propose(
  root: string,
  steward: string,
  run = RUN,
  release?: string,
): number {
  const target = release === undefined ? `PR #${PR}` : `Release ${release}`;
  const digest: StewardDigest = {
    version: 1,
    repo: REPO,
    drives: [{ number: PR, class: "done" }] as never,
    needs: [],
    queue: [],
    passes: [],
    failures: [],
    load: null,
    ...(release === undefined
      ? {}
      : {
          backlog: [{ kind: "rerun-checks", target, facts: "" }],
          releases: [
            {
              target,
              tag: release,
              item: "#23",
              eligible: true,
              checkRuns: {
                ok: true,
                value: {
                  head: HEAD,
                  runs: [run],
                  history: ok(releaseHistory(run)),
                },
              },
            },
          ],
        }),
  };
  keepStewardRun(steward, digest, NOW, root);
  expect(
    submitStewardRecords(
      steward,
      [
        {
          kind: "rerun-checks",
          target,
          run: String(run),
          reason:
            release === undefined
              ? "The failed job passed on the base."
              : "The failed job passed on another run of the releasing commit.",
        },
      ],
      root,
    ).ok,
  ).toBe(true);
  const kept = stewardRecords(REPO, root).at(-1);
  if (kept === undefined) throw new Error("the record was not kept");
  return kept.id;
}

function withRoot(body: (root: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const root = mkdtempSync(join(tmpdir(), "steward-rerun-"));
    try {
      await body(root);
    } finally {
      closeStateDb(root);
      rmSync(root, { recursive: true, force: true });
    }
  };
}

const input = (root: string, record: number, allowed = true) => ({
  repo: REPO,
  record,
  pr: PR,
  run: RUN,
  allowed,
  root,
});

const effectOf = (root: string, id: number) =>
  stewardRecords(REPO, root).find((r) => r.id === id);

describe("the steward's rerun-checks record", () => {
  test(
    "a run classified as a regression is not re-run",
    withRoot(async (root) => {
      const id = propose(root, "steward-1");
      // Failed on the base as well, no other passing run, and a code diagnostic in the log.
      const { forge, calls } = fakeForge(history(["failure"]));
      const result = await applyRerunChecks(input(root, id), forge, NOW);
      expect(result).toMatchObject({ kind: "refused" });
      expect(result.kind === "refused" && result.reason).toContain(
        "regression",
      );
      expect(calls.reruns).toEqual([]);
      expect(calls.comments).toEqual([]);
      expect(calls.reads).toContain(`log ${RUN}`);
      expect(effectOf(root, id)?.effect).toBe("refused");
      expect(stewardReranRun(REPO, RUN, root)).toBe(false);
    }),
  );

  test(
    "a second record for the same run is refused",
    withRoot(async (root) => {
      const first = propose(root, "steward-1");
      const { forge, calls } = fakeForge(history(["success"]));
      const applied = await applyRerunChecks(input(root, first), forge, NOW);
      expect(applied).toMatchObject({ kind: "rerun", why: "history" });
      expect(calls.reruns).toEqual([RUN]);
      expect(calls.comments).toHaveLength(1);
      expect(stewardReranRun(REPO, RUN, root)).toBe(true);

      const second = propose(root, "steward-2");
      const again = await applyRerunChecks(input(root, second), forge, NOW);
      expect(again).toEqual({
        kind: "refused",
        reason: "the steward already re-ran this run's failed jobs",
      });
      expect(calls.reruns).toEqual([RUN]);
      expect(effectOf(root, second)?.effect).toBe("refused");
      expect(effectOf(root, first)?.effect).toBe("rerun");

      // Another run of the same pull request is its own.
      const other = propose(root, "steward-3", RUN + 1);
      const next = await applyRerunChecks(
        { ...input(root, other), run: RUN + 1 },
        fakeForge(history(["success"])).forge,
        NOW,
      );
      expect(next).toMatchObject({ kind: "rerun" });
    }),
  );

  test(
    "re-runs a run whose failed log is the infrastructure's",
    withRoot(async (root) => {
      const id = propose(root, "steward-1");
      const { forge, calls } = fakeForge(history(["failure"]), {
        log: RUNNER_LOST_LOG,
      });
      const result = await applyRerunChecks(input(root, id), forge, NOW);
      expect(result).toMatchObject({ kind: "rerun", why: "infrastructure" });
      expect(calls.reruns).toEqual([RUN]);
      expect(calls.comments[0]).toContain(
        "CI-infrastructure classifier read the failed log",
      );
    }),
  );

  test(
    "does not read an infrastructure log that omits a failed job",
    withRoot(async (root) => {
      const id = propose(root, "steward-1");
      const { forge, calls } = fakeForge(history(["failure"]), {
        log: RUNNER_LOST_LOG,
      });
      const two: RerunForge = {
        ...forge,
        async run(run) {
          const read = await forge.run(run);
          return read?.ok
            ? ok({ ...read.value, failedJobs: ["test", "lint"] })
            : read;
        },
      };
      const result = await applyRerunChecks(input(root, id), two, NOW);
      expect(result).toMatchObject({ kind: "refused" });
      expect(calls.reruns).toEqual([]);
    }),
  );

  test(
    "does not send the re-run when the run was re-run during the reads",
    withRoot(async (root) => {
      const id = propose(root, "steward-1");
      const { forge, calls } = fakeForge(history(["success"]));
      let reads = 0;
      const racing: RerunForge = {
        ...forge,
        async run(run) {
          const read = await forge.run(run);
          reads += 1;
          return reads > 1 && read !== null && read.ok
            ? ok({ ...read.value, attempt: 2 })
            : read;
        },
      };
      const result = await applyRerunChecks(input(root, id), racing, NOW);
      expect(result).toMatchObject({ kind: "refused" });
      expect(calls.reruns).toEqual([]);
      expect(effectOf(root, id)?.effect ?? null).toBe(null);
    }),
  );

  const refusals: [
    string,
    { head?: string; conclusion?: string; attempt?: number },
    string,
  ][] = [
    [
      "a run whose commit is not the pull request's head",
      { head: "c".repeat(40) },
      "the run's commit is not the pull request's head",
    ],
    [
      "a run that did not end failed",
      { conclusion: "success" },
      "the run did not end failed",
    ],
    [
      "a cancelled run",
      { conclusion: "cancelled" },
      "the run did not end failed",
    ],
    [
      "a run someone re-ran already",
      { attempt: 2 },
      "the run was re-run already",
    ],
  ];
  for (const [name, options, reason] of refusals) {
    test(
      `refuses ${name}`,
      withRoot(async (root) => {
        const id = propose(root, "steward-1");
        const { forge, calls } = fakeForge(history(["success"]), options);
        expect(await applyRerunChecks(input(root, id), forge, NOW)).toEqual({
          kind: "refused",
          reason,
        });
        expect(calls.reruns).toEqual([]);
      }),
    );
  }

  test(
    "frames a need without reading the forge where policy does not allow the kind",
    withRoot(async (root) => {
      const id = propose(root, "steward-1");
      const { forge, calls } = fakeForge(history(["success"]));
      expect(
        await applyRerunChecks(input(root, id, false), forge, NOW),
      ).toEqual({ kind: "framed" });
      expect(calls.reads).toEqual([]);
      expect(calls.reruns).toEqual([]);
      expect(effectOf(root, id)?.applied).toBe(false);
    }),
  );

  test(
    "gives the record back when the forge does not take the re-run",
    withRoot(async (root) => {
      const id = propose(root, "steward-1");
      const refused = fakeForge(history(["success"]), { rerun: "refused" });
      expect(
        await applyRerunChecks(input(root, id), refused.forge, NOW),
      ).toMatchObject({ kind: "wait" });
      expect(effectOf(root, id)).toMatchObject({
        applied: false,
        effect: null,
      });
      expect(stewardReranRun(REPO, RUN, root)).toBe(false);
      const taken = fakeForge(history(["success"]));
      expect(
        await applyRerunChecks(input(root, id), taken.forge, NOW),
      ).toMatchObject({ kind: "rerun" });
      expect(taken.calls.reruns).toEqual([RUN]);
    }),
  );
});

describe("re-running release checks", () => {
  const TAG = "v1.2.3";
  const releaseInput = (root: string, record: number) => ({
    repo: REPO,
    record,
    release: TAG,
    run: RUN,
    allowed: true,
    root,
  });

  test(
    "refuses a run on a commit other than the releasing commit",
    withRoot(async (root) => {
      const id = propose(root, "steward-release", RUN, TAG);
      const { forge, calls } = fakeForge(releaseHistory(), {
        head: "c".repeat(40),
      });
      const result = await applyRerunChecks(
        releaseInput(root, id),
        { ...forge, recheckRelease: async () => ok(HEAD) },
        NOW,
      );
      expect(result).toEqual({
        kind: "refused",
        reason: "the run's commit is not the releasing commit",
      });
      expect(calls.reruns).toEqual([]);
      expect(calls.comments).toEqual([]);
    }),
  );

  test(
    "does not rerun if the tag is taken while the guard reads",
    withRoot(async (root) => {
      const id = propose(root, "steward-release", RUN, TAG);
      const { forge, calls } = fakeForge(releaseHistory());
      const result = await applyRerunChecks(
        releaseInput(root, id),
        { ...forge, recheckRelease: async () => ok(null) },
        NOW,
      );
      expect(result.kind).toBe("refused");
      expect(calls.reruns).toEqual([]);
      expect(effectOf(root, id)?.effect).toBe("refused");
    }),
  );

  test(
    "shares the run budget across release and pull request records",
    withRoot(async (root) => {
      const first = propose(root, "steward-release", RUN, TAG);
      const second = propose(root, "steward-pr");
      const { forge, calls } = fakeForge(releaseHistory());
      const result = await applyRerunChecks(
        releaseInput(root, first),
        { ...forge, recheckRelease: async () => ok(HEAD) },
        NOW,
      );
      expect(result).toMatchObject({ kind: "rerun", why: "history" });
      expect(calls.comments[0]).toContain(TAG);
      expect(await applyRerunChecks(input(root, second), forge, NOW)).toEqual({
        kind: "refused",
        reason: "the steward already re-ran this run's failed jobs",
      });
      expect(calls.reruns).toEqual([RUN]);
      expect(calls.comments).toHaveLength(1);
    }),
  );
});

describe("the rerun-checks record's edges", () => {
  test(
    "keeps the record spent when the re-run request may have landed",
    withRoot(async (root) => {
      const id = propose(root, "steward-1");
      const { forge } = fakeForge(history(["success"]), { rerun: "sent" });
      expect(await applyRerunChecks(input(root, id), forge, NOW)).toMatchObject(
        { kind: "uncertain" },
      );
      expect(effectOf(root, id)?.effect).toBe("rerun");
      expect(stewardReranRun(REPO, RUN, root)).toBe(true);
      const second = propose(root, "steward-2");
      const again = fakeForge(history(["success"]));
      expect(
        await applyRerunChecks(input(root, second), again.forge, NOW),
      ).toMatchObject({ kind: "refused" });
      expect(again.calls.reruns).toEqual([]);
    }),
  );

  test(
    "refuses the record when the forge refuses the re-run for good",
    withRoot(async (root) => {
      const id = propose(root, "steward-1");
      const { forge } = fakeForge(history(["success"]), {
        rerun: "unauthorized",
      });
      const result = await applyRerunChecks(input(root, id), forge, NOW);
      expect(result).toMatchObject({ kind: "refused" });
      expect(effectOf(root, id)?.effect).toBe("refused");
      expect(stewardReranRun(REPO, RUN, root)).toBe(false);
    }),
  );
});

describe("the rerun-checks history guard", () => {
  test("counts a pass on the base or on another run of the head, never the run itself", () => {
    expect(historyPasses(["test"], history(["success"]), RUN)).toBe(true);
    expect(
      historyPasses(
        ["test"],
        history(["failure"], [{ conclusion: "success", run: 202 }]),
        RUN,
      ),
    ).toBe(true);
    expect(
      historyPasses(
        ["test"],
        history(["failure"], [{ conclusion: "success", run: RUN }]),
        RUN,
      ),
    ).toBe(false);
  });

  test("needs a pass for every failed job, and a canonical run link for another run", () => {
    const two = history(["success"]);
    expect(historyPasses(["test", "lint"], two, RUN)).toBe(false);
    const odd = history([], [{ conclusion: "success", run: 202 }]);
    expect(historyPasses(["test"], odd, RUN)).toBe(true);
    const first = odd.failing[0];
    if (first === undefined) throw new Error("no history");
    const link = first.head[1];
    if (link === undefined) throw new Error("no link");
    link.url = "https://example.test/some/where";
    odd.failures = odd.failing;
    expect(historyPasses(["test"], odd, RUN)).toBe(false);
  });

  test("proves nothing from a truncated history, an unnamed job or an unknown source", () => {
    expect(
      historyPasses(
        ["test"],
        { ...history(["success"]), truncated: true },
        RUN,
      ),
    ).toBe(false);
    expect(historyPasses(["lint"], history(["success"]), RUN)).toBe(false);
    expect(historyPasses([], history(["success"]), RUN)).toBe(false);
    const unknown = history(["success"]);
    unknown.failing = unknown.failing.map((h) => ({
      ...h,
      source: "check:unknown",
    }));
    unknown.failures = unknown.failing;
    expect(historyPasses(["test"], unknown, RUN)).toBe(false);
  });
});

describe("the rerun-checks record and its reads", () => {
  test("a record names a pull request and a run id of digits", () => {
    const record = {
      kind: "rerun-checks",
      target: "PR #7",
      run: "101",
      reason: "Flaky.",
    };
    expect(checkedRecords([record]).ok).toBe(true);
    for (const run of ["0", "01", "12a", "", 101])
      expect(checkedRecords([{ ...record, run }]).ok).toBe(false);
    expect(checkedRecords([{ ...record, target: "#7" }]).ok).toBe(false);
    expect(checkedRecords([{ ...record, facts: "x" }]).ok).toBe(false);
  });

  test("reads a run's latest failed jobs, and refuses a partial job list", () => {
    const run = {
      id: RUN,
      head_sha: HEAD,
      status: "completed",
      conclusion: "failure",
      html_url: "https://example.test/run",
      run_attempt: 1,
    };
    const jobs = {
      total_count: 2,
      jobs: [
        { name: "test", conclusion: "failure" },
        { name: "lint", conclusion: "success" },
      ],
    };
    expect(workflowRunReading(run, jobs)).toEqual(
      ok({
        id: RUN,
        head: HEAD,
        status: "completed",
        conclusion: "failure",
        url: "https://example.test/run",
        attempt: 1,
        failedJobs: ["test"],
      }),
    );
    expect(workflowRunReading(run, { ...jobs, total_count: 3 }).ok).toBe(false);
    expect(workflowRunReading(run, { ...jobs, total_count: 1 }).ok).toBe(false);
    expect(workflowRunReading({ ...run, run_attempt: 0 }, jobs).ok).toBe(false);
    expect(workflowRunReading({ ...run, run_attempt: 1.5 }, jobs).ok).toBe(
      false,
    );
    const odd = (job: object) => ({ total_count: 1, jobs: [job] });
    expect(
      workflowRunReading(run, odd({ name: "t", conclusion: "weird" })).ok,
    ).toBe(false);
    expect(
      workflowRunReading(run, odd({ name: "", conclusion: "failure" })).ok,
    ).toBe(false);
    expect(
      workflowRunReading(run, {
        total_count: 2,
        jobs: [
          { name: "t", conclusion: "failure" },
          { name: "t", conclusion: "failure" },
        ],
      }).ok,
    ).toBe(false);
    expect(workflowRunReading({ ...run, head_sha: 1 }, jobs).ok).toBe(false);
  });

  test("the announcement is fixed text naming the run and how to reverse it", () => {
    const body = rerunAnnouncement(
      {
        id: RUN,
        head: HEAD,
        status: "completed",
        conclusion: "failure",
        url: "https://example.test/run",
        attempt: 1,
        failedJobs: ["test"],
      },
      "history",
    );
    expect(body).toContain(`workflow run ${RUN}`);
    expect(body).toContain("passed on the base or on another run of this head");
    expect(body).toContain("cancel the re-run");
    expect(body).not.toContain("Flaky");
  });
});
