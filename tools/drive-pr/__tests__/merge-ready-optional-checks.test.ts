import { describe, expect, it } from "bun:test";
import {
  checkPattern,
  type MergeFacts,
  type ReadyRules,
  readiness,
} from "../../../packages/harness/src/skills/drive-pr/lib/merge-ready.ts";

const HEAD = "a".repeat(40);
const RULES: ReadyRules = {
  reviewerApp: "example-review",
  reviewerCheck: checkPattern("^ai[ _-]?review(\\s*\\(.+\\))?$"),
  ciHoldLabel: "ci:hold",
};

const baseFacts = (over: Partial<MergeFacts> = {}): MergeFacts => ({
  slug: "example-org/example-repo",
  number: 41,
  head: HEAD,
  converged: true,
  verifiedSha: HEAD,
  held: false,
  draft: false,
  mergeable: "MERGEABLE",
  mergeState: "CLEAN",
  mergeQueue: false,
  reviewDecision: null,
  authorAssociation: "MEMBER",
  authorRepositoryWriter: true,
  labels: [],
  unresolvedThreads: 0,
  checks: [
    {
      name: "AI review",
      app: "example-review",
      required: false,
      state: "success",
      startedAt: "2026-11-08T10:00:00Z",
    },
    {
      name: "test",
      app: "github-actions",
      required: true,
      state: "success",
      startedAt: "2026-11-08T10:00:00Z",
    },
  ],
  reviews: [],
  requested: [],
  methods: { squash: true, merge: true, rebase: false },
  partial: null,
  ...over,
});

describe("readiness wording for failing non-required checks", () => {
  it("names one, several, and unknown failing non-required checks while keeping PR ready", () => {
    const clean = readiness(baseFacts(), RULES);
    expect([clean.place, clean.lane]).toEqual(["ready", "merge-now"]);
    expect(clean.says).not.toContain("isn't required");

    const one = readiness(
      baseFacts({
        mergeState: "UNSTABLE",
        checks: [
          ...baseFacts().checks,
          {
            name: "lint",
            app: "github-actions",
            required: false,
            state: "failure",
            startedAt: null,
          },
        ],
      }),
      RULES,
    );
    expect([one.place, one.lane]).toEqual(["ready", "merge-now"]);
    expect(one.says).toContain(
      "Ready to merge. One check failed that isn't required: lint.",
    );

    const three = readiness(
      baseFacts({
        mergeState: "UNSTABLE",
        checks: [
          ...baseFacts().checks,
          {
            name: "lint",
            app: "github-actions",
            required: false,
            state: "failure",
            startedAt: null,
          },
          {
            name: "coverage",
            app: "github-actions",
            required: false,
            state: "failure",
            startedAt: null,
          },
          {
            name: "docs",
            app: "github-actions",
            required: false,
            state: "failure",
            startedAt: null,
          },
        ],
      }),
      RULES,
    );
    expect([three.place, three.lane]).toEqual(["ready", "merge-now"]);
    expect(three.says).toContain(
      "Ready to merge. 3 checks failed that aren't required: lint, coverage, docs.",
    );

    const unreadable = readiness(baseFacts({ mergeState: "UNSTABLE" }), RULES);
    expect([unreadable.place, unreadable.lane]).toEqual(["ready", "merge-now"]);
    expect(unreadable.says).toContain(
      "Ready to merge. A check failed that isn't required, and its name is not known.",
    );

    const running = readiness(
      baseFacts({
        mergeState: "UNSTABLE",
        checks: [
          ...baseFacts().checks,
          {
            name: "lint",
            app: "github-actions",
            required: false,
            state: "pending",
            startedAt: null,
          },
        ],
      }),
      RULES,
    );
    expect([running.place, running.lane]).toEqual(["ready", "merge-now"]);
    expect(running.says).not.toContain("isn't required");

    const requiredFail = readiness(
      baseFacts({
        mergeState: "UNSTABLE",
        checks: [
          ...baseFacts().checks.slice(0, 1),
          {
            name: "test",
            app: "github-actions",
            required: true,
            state: "failure",
            startedAt: null,
          },
        ],
      }),
      RULES,
    );
    expect(requiredFail.place).not.toBe("ready");
    expect(requiredFail.says).not.toContain("isn't required");
  });
});
