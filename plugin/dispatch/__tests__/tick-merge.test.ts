import { describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HeadCheck } from "../../skills/drive-pr/scripts/lib/merge-ready.ts";
import type { SummaryReport } from "../../skills/drive-pr/scripts/summary-findings.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { labeled, openPr, world } from "./fixtures.ts";
import { DEFAULT_LABELS } from "../lib/labels.ts";
import { machineFile } from "./launch-fixtures.ts";
import {
  type MergeAdmission,
  type MergePolicy,
  parseMergePolicy,
} from "../lib/merge-policy.ts";
import {
  changesWorkflowFiles,
  mergeStageSelection,
  mergeWithinLabelScope,
  reviewDispositionsMatch,
  reviewerCheckAtCertificate,
  sendWithFreshAdmission,
  settledReviewSummary,
} from "../lib/tick-merge.ts";

const HEAD = "a".repeat(40);
const AT = "2026-12-05T12:00:00.000Z";
const CERTIFIED_AT = "2026-12-05T12:10:00.000Z";

function policy(): MergePolicy {
  const parsed = parseMergePolicy({
    pull_requests: {
      merge: {
        identity: { app_id: 17, installation_id: 42 },
        classes: [
          {
            name: "routine",
            max_size: "small",
            max_changed_lines: 200,
            required_checks: ["gates"],
            reviewer_check: "AI review",
          },
        ],
      },
    },
    review: { reviewer_app: "example-review" },
  });
  if (!parsed.ok || parsed.value === null)
    throw new Error("the review fixture's policy did not parse");
  return parsed.value;
}

const grant: MergeAdmission = {
  className: "routine",
  head: HEAD,
  method: "squash",
  checks: ["gates", "AI review"],
  certificate: { head: HEAD, at: CERTIFIED_AT },
};

const reviewed: HeadCheck = {
  name: "AI review",
  app: "example-review",
  required: false,
  state: "success",
  id: 1,
  startedAt: AT,
  completedAt: AT,
};

function summary(): SummaryReport {
  return {
    pr: 7,
    stickyCommentId: 100,
    declaredUnanchored: 0,
    total: 0,
    findings: [],
    unaddressed: [],
    ignoredBacklog: [],
    notBlockingBacklog: [],
  };
}

describe("certified review evidence", () => {
  test("a reviewer rerun completed after convergence cannot reuse its certificate", () => {
    const certificate = { head: HEAD, at: CERTIFIED_AT };
    expect(
      reviewerCheckAtCertificate(
        { checks: [reviewed] },
        policy(),
        grant,
        certificate,
      ),
    ).toEqual(reviewed);
    const rerun = {
      ...reviewed,
      id: 2,
      startedAt: "2026-12-05T12:11:00.000Z",
      completedAt: "2026-12-05T12:12:00.000Z",
    };
    expect(
      reviewerCheckAtCertificate(
        { checks: [reviewed, rerun] },
        policy(),
        grant,
        certificate,
      ),
    ).toBeNull();
  });

  test("an unreadable or unanswered summary finding fails closed", () => {
    expect(settledReviewSummary(null)).toBeNull();
    expect(settledReviewSummary(summary())).toEqual(summary());
    expect(
      settledReviewSummary({
        ...summary(),
        total: 1,
        findings: [
          {
            fingerprint: "new-finding",
            source: "body",
            path: "merge-journal.ts",
            line: null,
            severity: "medium",
            category: "correctness",
            text: "A new summary-only finding",
            addressed: false,
          },
        ],
        unaddressed: [
          {
            fingerprint: "new-finding",
            source: "body",
            path: "merge-journal.ts",
            line: null,
            severity: "medium",
            category: "correctness",
            text: "A new summary-only finding",
            addressed: false,
          },
        ],
      }),
    ).toBeNull();
  });

  test("final preflight requires the admitted Ready timeline and dispositions", () => {
    const timeline = [
      { event: "ready_for_review", created_at: AT },
      { event: "labeled", created_at: "2026-12-05T12:01:00.000Z" },
    ];
    const expected = { summary: summary(), timeline };
    expect(reviewDispositionsMatch(expected, summary(), timeline)).toBe(true);
    expect(reviewDispositionsMatch(expected, summary(), [])).toBe(false);
    expect(
      reviewDispositionsMatch(expected, summary(), timeline.slice(0, 1)),
    ).toBe(false);
  });
});

test("only the rearm stage admits merges, while follow-up reconciles their audits", () => {
  expect(mergeStageSelection(new Set(["rearm"]))).toEqual({
    merge: true,
    reconcile: true,
  });
  expect(mergeStageSelection(new Set(["followup"]))).toEqual({
    merge: false,
    reconcile: true,
  });
  expect(mergeStageSelection(new Set(["notify"]))).toEqual({
    merge: false,
    reconcile: false,
  });
});

test("workflow permission is requested for either side of a workflow rename, never ordinary files", () => {
  expect(
    changesWorkflowFiles([
      { path: "src/change.ts", status: "modified" },
      {
        path: "docs/deploy.md",
        status: "renamed",
        previousPath: "docs/old.md",
      },
    ]),
  ).toBe(false);
  expect(
    changesWorkflowFiles([
      {
        path: "docs/deploy.md",
        status: "renamed",
        previousPath: ".github/workflows/deploy.yml",
      },
    ]),
  ).toBe(true);
  expect(
    changesWorkflowFiles([
      {
        path: ".github/workflows/deploy.yml",
        status: "renamed",
        previousPath: "docs/deploy.md",
      },
    ]),
  ).toBe(true);
});

test("fresh merge evidence must still carry a dispatcher label in scoped repositories", () => {
  const scope = { ...DEFAULT_LABELS, enabled: true, onlyLabeled: true };
  expect(mergeWithinLabelScope(scope, ["jig:converged"])).toBe(true);
  expect(mergeWithinLabelScope(scope, ["routine"])).toBe(false);
  expect(mergeWithinLabelScope(DEFAULT_LABELS, [])).toBe(true);
});

test("a policy-disabled new host preserves another writer's outcome label", async () => {
  const w = world();
  try {
    w.setPrs("open", [
      labeled(openPr(7, "feature/outcome"), "jig:auto-merged"),
    ]);
    machineFile(w, [], {}, ["rearm"]);
    const run = await w.dispatch(["--apply", "--json"]);
    expectSpawnExit(run, 0);
    const pulls = JSON.parse(
      readFileSync(join(w.dir, "prs-open.json"), "utf8"),
    ) as Array<{ labels: Array<{ name: string }> }>;
    expect(pulls[0]?.labels).toEqual([{ name: "jig:auto-merged" }]);
  } finally {
    w.close();
  }
}, 30_000);

test("stale admission is read again and changed workflow evidence refuses the write", async () => {
  const initial = {
    readStartedAt: 0,
    evidence: { tracker: { state: "started" } },
  };
  const reread = {
    readStartedAt: 61_000,
    evidence: { tracker: { state: "closed" } },
  };
  const sent: number[] = [];
  let reads = 0;
  const outcome = await sendWithFreshAdmission(
    initial,
    async (attempt) => {
      sent.push(attempt.readStartedAt);
      return "stale";
    },
    async () => {
      reads++;
      return reread;
    },
  );
  expect(outcome).toBe("changed");
  expect(reads).toBe(1);
  expect(sent).toEqual([0]);
});

test("stale admission with unchanged evidence sends using the refreshed read", async () => {
  const initial = { readStartedAt: 0, evidence: { branch: "main" } };
  const reread = { ...initial, readStartedAt: 61_000 };
  const sent: number[] = [];
  const outcome = await sendWithFreshAdmission(
    initial,
    async (attempt) => {
      sent.push(attempt.readStartedAt);
      return attempt === initial ? "stale" : "settled";
    },
    async () => reread,
  );
  expect(outcome).toBe("settled");
  expect(sent).toEqual([0, 61_000]);
});

test("an unverified delegated merge records a need and stops subsequent ticks", () => {
  const w = world();
  try {
    mkdirSync(join(w.home, ".jig"), { recursive: true });
    const check = (program: string) => {
      const run = Bun.spawnSync([process.execPath, "-e", program], {
        env: w.env,
        stdout: "pipe",
        stderr: "pipe",
      });
      expectSpawnExit(run, 0);
    };
    check(`
      import { mergeVerificationNeed } from "./plugin/dispatch/lib/merge-pause.ts";
      const reason = "PR #7 expected main at ${HEAD}. The post-merge read did not answer.";
      const { action: need, stopped } = mergeVerificationNeed("sample/project", 7, "https://example.test/pull/7", "${HEAD}", reason);
      if (!stopped || need.cause !== "needs-person" || need.target !== "PR #7" || !need.reason.includes(reason) ||
          need.notice.key !== "sample/project PR #7 delegated merge needs attention: unverified at head ${HEAD}")
        throw new Error("the notification lost evidence");
    `);
    check(`
      import { pauseReason } from "./plugin/dispatch/lib/merge-pause.ts";
      if (pauseReason() === null) throw new Error("the next tick would allow a merge");
    `);
    expect(readFileSync(join(w.home, ".jig", "merge.pause"), "utf8")).toContain(
      "PR #7",
    );
  } finally {
    w.close();
  }
});
