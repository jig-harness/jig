import { describe, expect, it } from "bun:test";
import { ok } from "../../shared/outcome.ts";
import type { HeadCheck } from "../../skills/drive-pr/scripts/lib/merge-ready.ts";
import {
  evaluateMergePolicy,
  type MergePolicy,
  type MergePolicyInput,
  parseMergePolicy,
} from "../lib/merge-policy.ts";

const HEAD = "a".repeat(40);
const MOVED = "b".repeat(40);
const AT = "2026-12-05T12:32:00.000Z";
const REVIEW_APP = "example-review";
const BOT = "example-updates[bot]";
const CHECKS: HeadCheck[] = [
  {
    name: "gates",
    state: "success",
    app: "checks",
    required: true,
    startedAt: AT,
  },
  {
    name: "AI review",
    state: "success",
    app: REVIEW_APP,
    required: false,
    startedAt: AT,
  },
];

const SMALL = {
  name: "small-unflagged",
  commits: ["fix", "chore(dispatch)"],
  authors: ["own"],
  max_size: "small",
  max_changed_lines: 200,
  refuse_labels: ["hitl", "security"],
  refuse_paths: ["migrations/**", "infra/**"],
  required_checks: ["gates"],
  reviewer_check: "AI review",
};

const IDENTITY = { app_id: 17, installation_id: 42 };

function config(classes: unknown = [SMALL]): Record<string, unknown> {
  return {
    pull_requests: { merge: { identity: IDENTITY, classes } },
    review: { reviewer_app: REVIEW_APP },
  };
}

function policy(values = config()): MergePolicy {
  const parsed = parseMergePolicy(values);
  expect(parsed.ok).toBe(true);
  expect(parsed.ok && parsed.value).toBeTruthy();
  return (parsed as { ok: true; value: MergePolicy }).value;
}

function input(override: Partial<MergePolicyInput> = {}): MergePolicyInput {
  return {
    facts: {
      head: HEAD,
      base: "main",
      draft: false,
      mergeable: "MERGEABLE",
      mergeState: "CLEAN",
      mergeQueue: false,
      reviewDecision: null,
      author: "example-maintainer",
      authorAssociation: "MEMBER",
      crossRepository: false,
      labels: [],
      unresolvedThreads: 0,
      checks: CHECKS,
      methods: { squash: true, merge: false, rebase: false },
      partial: null,
    },
    defaultBranch: "main",
    certificate: { head: HEAD, at: AT },
    listedHead: HEAD,
    killed: false,
    holdLabels: ["jig:hold", "jig:merge-hold", "ci:hold"],
    tracker: { labels: [], size: "xs" },
    files: [{ path: "src/report.ts", status: "modified" }],
    changedLines: 60,
    commits: ["fix(dispatch): report a missing session"],
    ...override,
  };
}

function changeOverlay(
  before: string,
  after: string,
): Partial<MergePolicyInput> {
  return {
    files: [{ path: ".config/jig.yaml", status: "modified" }],
    overlay: { before, after },
    commits: ["chore(dispatch): set the pickup deadline"],
  };
}

describe("parseMergePolicy", () => {
  it("disables delegation without a policy", () => {
    expect(parseMergePolicy({ pull_requests: { mark_ready: true } })).toEqual(
      ok(null),
    );
  });

  it("reads the default branch's policy and defaults to squash", () => {
    const parsed = policy();
    expect(parsed.identity).toEqual({ appId: 17, installationId: 42 });
    expect(parsed.classes.map((c) => [c.name, c.method])).toEqual([
      ["small-unflagged", "squash"],
    ]);
  });

  it.each([
    {
      why: "commit selector",
      changed: { commits: ["chore(dispatch)", "anything: goes"] },
    },
    { why: "class key", changed: { max_changed_line: 200 } },
    { why: "glob", changed: { refuse_paths: ["infra/{broken"] } },
    { why: "required checks", changed: { required_checks: [] } },
    {
      why: "identity credential in repository",
      identity: { ...IDENTITY, private_key: "forbidden" },
    },
  ])(
    "rejects the entire policy for a malformed $why",
    ({ changed, identity }) => {
      const values = config([SMALL, { ...SMALL, name: "second", ...changed }]);
      if (identity !== undefined) {
        values.pull_requests = { merge: { identity, classes: [SMALL] } };
      }
      expect(parseMergePolicy(values)).toMatchObject({
        ok: false,
        failure: { code: "invalid-merge-policy" },
      });
    },
  );
});

describe("evaluateMergePolicy", () => {
  it("admits a qualifying PR and pins the recorded evidence", () => {
    expect(evaluateMergePolicy(policy(), input())).toEqual(
      ok({
        className: SMALL.name,
        head: HEAD,
        method: "squash",
        checks: ["gates", "AI review"],
        certificate: { head: HEAD, at: AT },
      }),
    );
  });

  it("refuses a moved head, including when a fresh check and listing agree", () => {
    const pr = input();
    expect(
      evaluateMergePolicy(
        policy(),
        input({
          listedHead: MOVED,
          facts: { ...pr.facts, head: MOVED },
        }),
      ),
    ).toMatchObject({ ok: false, failure: { code: "moved-head" } });
  });

  it("refuses an uncertified head even when the merge-ready label is present", () => {
    const pr = input();
    expect(
      evaluateMergePolicy(
        policy(),
        input({
          facts: { ...pr.facts, labels: ["jig:ready", "jig:auto-merged"] },
          certificate: null,
        }),
      ),
    ).toMatchObject({ ok: false, failure: { code: "uncertified-head" } });
  });

  it("refuses a change to the merge policy, including one alongside a dispatch edit", () => {
    const before =
      "pull_requests: { merge: { classes: [small] } }\ndispatch: { pickup_deadline: 60 }";
    const after =
      "pull_requests: { merge: { classes: [large] } }\ndispatch: { pickup_deadline: 120 }";
    expect(
      evaluateMergePolicy(policy(), input(changeOverlay(before, after))),
    ).toMatchObject({ ok: false, failure: { code: "protected-path" } });
  });

  it("admits a change confined to the dispatch section", () => {
    const before =
      "dispatch: { pickup_deadline: 60 }\nci: { required_checks: [gates] }";
    const after =
      "dispatch: { pickup_deadline: 120 }\nci: { required_checks: [gates] }";
    expect(
      evaluateMergePolicy(policy(), input(changeOverlay(before, after))),
    ).toMatchObject({ ok: true });
  });

  it("refuses a dispatch change that changes the stop label's prefix", () => {
    const before = "dispatch: { labels: { prefix: jig } }";
    const after = "dispatch: { labels: { prefix: operations } }";
    expect(
      evaluateMergePolicy(policy(), input(changeOverlay(before, after))),
    ).toMatchObject({ ok: false, failure: { code: "protected-path" } });
  });

  it("refuses an excluded label on the linked tracker item", () => {
    expect(
      evaluateMergePolicy(
        policy(),
        input({ tracker: { labels: ["Security"], size: "xs" } }),
      ),
    ).toMatchObject({ ok: false, failure: { code: "excluded-label" } });
  });

  it.each([
    { where: "pull request", label: "HITL" },
    { where: "linked tracker item", label: "hitl:legal" },
  ])(
    "refuses the human-decision label on the $where independently of class exclusions",
    ({ where, label }) => {
      const admitted = policy(config([{ ...SMALL, refuse_labels: [] }]));
      const pr = input();
      const change: Partial<MergePolicyInput> =
        where === "pull request"
          ? { facts: { ...pr.facts, labels: [label] } }
          : { tracker: { labels: [label], size: "xs" } };
      expect(evaluateMergePolicy(admitted, input(change))).toMatchObject({
        ok: false,
        failure: { code: "excluded-label" },
      });
    },
  );

  it("reads the repository's own human-decision label on both evidence sources", () => {
    const admitted = policy({
      ...config([{ ...SMALL, refuse_labels: [] }]),
      issue_tracker: { labels: { hitl: "human-decision" } },
    });
    const pr = input();
    const changes: Partial<MergePolicyInput>[] = [
      { facts: { ...pr.facts, labels: ["Human-Decision"] } },
      { tracker: { labels: ["human-decision:legal"], size: "xs" } },
    ];
    for (const change of changes) {
      expect(evaluateMergePolicy(admitted, input(change))).toMatchObject({
        ok: false,
        failure: { code: "excluded-label" },
      });
    }
  });

  it("refuses an excluded path even when a rename moved it to an ordinary path", () => {
    expect(
      evaluateMergePolicy(
        policy(),
        input({
          files: [
            {
              path: "src/report.ts",
              previousPath: "migrations/report.ts",
              status: "renamed",
            },
          ],
        }),
      ),
    ).toMatchObject({ ok: false, failure: { code: "excluded-path" } });
  });

  it.each([
    "AGENTS.md",
    "plugin/dispatch/AGENTS.md",
    ".claude/skills/website-update/SKILL.md",
    "scripts/gates.ts",
    "scripts/check-throws.ts",
    "scripts/dispatch-gates.ts",
    "tools/quality/ratchet.jsonc",
  ])("protects the repository control-plane path %s", (path) => {
    expect(
      evaluateMergePolicy(
        policy(),
        input({ files: [{ path, status: "modified" }] }),
      ),
    ).toMatchObject({ ok: false, failure: { code: "protected-path" } });
  });

  it("refuses a change whose file status does not establish all the affected paths", () => {
    expect(
      evaluateMergePolicy(
        policy(),
        input({
          files: [{ path: "src/report.ts", status: "unknown" }],
        }),
      ),
    ).toMatchObject({ ok: false, failure: { code: "paths-unreadable" } });
  });

  it("refuses when the host kill switch is set", () => {
    expect(
      evaluateMergePolicy(policy(), input({ killed: true })),
    ).toMatchObject({ ok: false, failure: { code: "host-paused" } });
  });

  it.each(["jig:hold", "jig:merge-hold", "ci:hold"])(
    "refuses the %s label",
    (label) => {
      const pr = input();
      expect(
        evaluateMergePolicy(
          policy(),
          input({ facts: { ...pr.facts, labels: [label] } }),
        ),
      ).toMatchObject({ ok: false, failure: { code: "held" } });
    },
  );

  it("never falls through an admitted selector when that class refuses the size", () => {
    const admitted = policy(
      config([SMALL, { ...SMALL, name: "larger", max_size: "large" }]),
    );
    expect(
      evaluateMergePolicy(
        admitted,
        input({ tracker: { labels: [], size: "large" }, changedLines: 1 }),
      ),
    ).toMatchObject({ ok: false, failure: { code: "size" } });
  });

  it("uses size from the diff only when the tracker has no size", () => {
    expect(
      evaluateMergePolicy(
        policy(),
        input({ tracker: null, changedLines: 201 }),
      ),
    ).toMatchObject({ ok: false, failure: { code: "size" } });
    expect(
      evaluateMergePolicy(
        policy(),
        input({ tracker: { labels: [], size: null }, changedLines: 200 }),
      ),
    ).toMatchObject({ ok: true });
    expect(
      evaluateMergePolicy(policy(), input({ tracker: "unreadable" })),
    ).toMatchObject({ ok: false, failure: { code: "tracker-unreadable" } });
  });

  it("selects all commits, the author, and each changed path", () => {
    const admitted = policy(
      config([
        { ...SMALL, authors: ["example-maintainer"], paths: ["src/**"] },
      ]),
    );
    expect(evaluateMergePolicy(admitted, input())).toMatchObject({ ok: true });
    const pr = input();
    for (const change of [
      { commits: ["fix: improve a report", "chore(release): publish"] },
      {
        files: [
          {
            path: "src/report.ts",
            previousPath: "lib/report.ts",
            status: "renamed",
          },
        ],
      },
      { facts: { ...pr.facts, author: "other-maintainer" } },
    ]) {
      expect(evaluateMergePolicy(admitted, input(change))).toMatchObject({
        ok: false,
        failure: { code: "no-class" },
      });
    }
  });

  it.each(["own", "trusted-automation"])(
    "requires the reserved %s selector to match the role",
    (login) => {
      const pr = input();
      const admitted = policy(config([{ ...SMALL, authors: [login] }]));
      expect(
        evaluateMergePolicy(
          admitted,
          input({
            facts: { ...pr.facts, author: login, authorAssociation: "NONE" },
          }),
        ),
      ).toMatchObject({ ok: false, failure: { code: "no-class" } });
    },
  );

  it("requires the reviewer check to come from the default branch's reviewer app", () => {
    const pr = input();
    const checks = CHECKS.map((check) =>
      check.name === "AI review" ? { ...check, app: "other-app" } : check,
    );
    expect(
      evaluateMergePolicy(policy(), input({ facts: { ...pr.facts, checks } })),
    ).toMatchObject({ ok: false, failure: { code: "reviewer-check" } });
  });

  it("requires a trusted producer for a policy-only class check", () => {
    const pr = input();
    const checks = CHECKS.map((check) =>
      check.name === "gates" ? { ...check, app: null, required: false } : check,
    );
    expect(
      evaluateMergePolicy(policy(), input({ facts: { ...pr.facts, checks } })),
    ).toMatchObject({ ok: false, failure: { code: "required-check" } });

    const forgeRequired = checks.map((check) =>
      check.name === "gates" ? { ...check, required: true } : check,
    );
    expect(
      evaluateMergePolicy(
        policy(),
        input({ facts: { ...pr.facts, checks: forgeRequired } }),
      ),
    ).toMatchObject({ ok: true });
  });

  it("requires a trusted producer for a policy-only ci.required_checks check", () => {
    const admitted = policy({
      ...config(),
      ci: { required_checks: ["policy"] },
    });
    const pr = input();
    const policyCheck: HeadCheck = {
      name: "policy",
      state: "success",
      app: null,
      required: false,
      startedAt: AT,
    };
    const checks = [...CHECKS, policyCheck];
    expect(
      evaluateMergePolicy(admitted, input({ facts: { ...pr.facts, checks } })),
    ).toMatchObject({ ok: false, failure: { code: "required-check" } });

    const fromApp = checks.map((check) =>
      check.name === "policy" ? { ...check, app: "ci-app" } : check,
    );
    expect(
      evaluateMergePolicy(
        admitted,
        input({ facts: { ...pr.facts, checks: fromApp } }),
      ),
    ).toMatchObject({ ok: true });
  });

  it("refuses a passing older reviewer attempt when the new attempt is pending", () => {
    const pr = input();
    const checks: HeadCheck[] = [
      ...CHECKS.map((check) => ({ ...check, id: 1 })),
      {
        name: "AI review",
        app: REVIEW_APP,
        required: false,
        state: "pending",
        startedAt: null,
        id: 2,
      },
    ];
    expect(
      evaluateMergePolicy(policy(), input({ facts: { ...pr.facts, checks } })),
    ).toMatchObject({ ok: false, failure: { code: "reviewer-check" } });
  });

  it("refuses when incomplete attempt IDs and timestamps disagree over a pending review", () => {
    const pr = input();
    const review = CHECKS.find(
      (check) => check.app === REVIEW_APP,
    ) as HeadCheck;
    const earlier = "2026-12-05T12:30:00.000Z";
    const checks: HeadCheck[] = [
      ...CHECKS.filter((check) => check.app !== REVIEW_APP),
      { ...review, id: 1 },
      { ...review, id: 2, state: "pending", startedAt: earlier },
      { ...review, id: null, startedAt: earlier },
    ];
    expect(
      evaluateMergePolicy(policy(), input({ facts: { ...pr.facts, checks } })),
    ).toMatchObject({ ok: false, failure: { code: "reviewer-check" } });
  });

  it("requires a successful check run from every app that skips drafts", () => {
    const values = {
      ...config(),
      review: {
        reviewer_app: REVIEW_APP,
        draft_skipping_reviewers: ["second-review"],
      },
    };
    const admitted = policy(values);
    const pr = input({ reviewTimeline: [] });
    expect(evaluateMergePolicy(admitted, pr)).toMatchObject({
      ok: false,
      failure: { code: "draft-review" },
    });
    const checks: HeadCheck[] = [
      ...CHECKS,
      {
        name: "Additional review",
        app: "second-review",
        required: false,
        state: "success",
        startedAt: AT,
      },
    ];
    expect(
      evaluateMergePolicy(
        admitted,
        input({ reviewTimeline: [], facts: { ...pr.facts, checks } }),
      ),
    ).toMatchObject({ ok: true });
  });

  it("requires draft-skipping review evidence after the newest Ready event at an unchanged head", () => {
    const admitted = policy({
      ...config(),
      review: {
        reviewer_app: REVIEW_APP,
        draft_skipping_reviewers: ["second-review"],
      },
    });
    const readyAt = "2026-12-05T12:33:00.000Z";
    const freshAt = "2026-12-05T12:34:00.000Z";
    const reviewTimeline = [
      { event: "ready_for_review", created_at: "2026-12-05T12:00:00.000Z" },
      { event: "ready_for_review", created_at: readyAt },
    ];
    const pr = input({ reviewTimeline });
    const staleReview: HeadCheck = {
      name: "Additional review",
      app: "second-review",
      required: false,
      state: "success",
      startedAt: AT,
      id: 1,
    };
    const checks = [...CHECKS, staleReview];
    expect(
      evaluateMergePolicy(
        admitted,
        input({
          reviewTimeline,
          facts: { ...pr.facts, checks },
        }),
      ),
    ).toMatchObject({ ok: false, failure: { code: "draft-review" } });

    const reviewed = [
      ...checks,
      { ...staleReview, id: 2, startedAt: freshAt, completedAt: freshAt },
    ];
    expect(
      evaluateMergePolicy(
        admitted,
        input({
          reviewTimeline,
          facts: { ...pr.facts, checks: reviewed },
        }),
      ),
    ).toMatchObject({ ok: true });
  });

  it("permits an explicitly selected workflow only with exact-head trusted-automation proof", () => {
    const workflow = ".github/workflows/test.yml";
    const botClass = {
      ...SMALL,
      authors: ["trusted-automation"],
      paths: [".github/workflows/**"],
    };
    const trusted = [{ login: BOT, paths: [".github/workflows/**"] }];
    function allowBot(paths: string[]) {
      return policy({
        ...config(),
        pull_requests: {
          merge: { identity: IDENTITY, classes: [{ ...botClass, paths }] },
          trusted_automation: trusted,
        },
      });
    }
    const pr = input();
    const byBot = input({
      facts: { ...pr.facts, author: BOT, authorAssociation: "NONE" },
      files: [{ path: workflow, status: "modified" }],
      automation: ok({
        head: HEAD,
        commits: [{ sha: HEAD, login: BOT, committer: BOT, verified: true }],
        files: [{ path: workflow, previous: null, patch: null }],
      }),
    });
    expect(evaluateMergePolicy(allowBot(botClass.paths), byBot)).toMatchObject({
      ok: true,
    });
    expect(evaluateMergePolicy(allowBot(["**"]), byBot)).toMatchObject({
      ok: false,
      failure: { code: "protected-path" },
    });
    const { automation: _automation, ...withoutAutomation } = byBot;
    expect(
      evaluateMergePolicy(allowBot(botClass.paths), withoutAutomation),
    ).toMatchObject({ ok: false, failure: { code: "automation-unreadable" } });
  });
});
