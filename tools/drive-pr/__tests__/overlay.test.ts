/**
 * The drive loop's consumer values (`scripts/lib/overlay.ts`): each optional,
 * each with its mechanism default, and the environment overrides winning over
 * the configuration file.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  baseBranch,
  changeAreasCatalogPath,
  ciHoldLabelSetting,
  isReviewerLogin,
  requiredChecksSetting,
  reviewedShaMarker,
  reviewerApp,
  reviewerCheckPattern,
  reviewerEvidence,
  reviewerEvidenceProblem,
  reviewerExpected,
  reviewerLabel,
  reviewerPollMaxSeconds,
  reviewsDrafts,
  skipNoticeMarker,
  stickyMarker,
  validationPlanCommand,
} from "../../../plugin/shared/drive/overlay.ts";
import {
  ciRepairPolicyOverlay,
  ciRepairSkillSetting,
} from "../../../packages/harness/src/skills/drive-pr/lib/ci-repair-overlay.ts";
import { isReviewerCheck } from "../../../packages/harness/src/skills/drive-pr/lib/status/evidence.ts";

const KEYS = [
  "JIG_OVERLAY",
  "DRIVE_PR_REVIEWER_APP",
  "DRIVE_PR_BASE_BRANCH",
  "DRIVE_PR_REVIEWER_CHECK",
  "DRIVE_PR_STICKY_MARKER",
  "DRIVE_PR_SHA_MARKER",
  "DRIVE_PR_SKIP_NOTICE_MARKER",
  "DRIVE_PR_REVIEWER_EVIDENCE",
  "DRIVE_PR_TARGET",
  "DRIVE_PR_POLICY_BASE",
  "DRIVE_PR_POLICY_BOUND",
  "DRIVE_PR_POLICY_BASE_UNREADABLE",
  "JIG_CONSUMER_ROOT",
  "JIG__CI__REPAIR_SKILL",
] as const;
let saved: Record<string, string | undefined>;
let dir: string;

function overlay(text: string): void {
  const path = join(dir, `overlay-${Math.random()}.yaml`);
  writeFileSync(path, text);
  process.env.JIG_OVERLAY = path;
}

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
  for (const k of KEYS) delete process.env[k];
  dir = mkdtempSync(join(tmpdir(), "drive-overlay-"));
});

afterEach(() => {
  for (const k of KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
  rmSync(dir, { recursive: true, force: true });
});

const run = (app: string, name = "AI review") => ({
  name,
  status: "completed",
  conclusion: "success",
  app,
  title: "",
  id: 1,
  started: null,
});

describe("reviewer identity", () => {
  it("reads review.reviewer_app, and the environment overrides it", () => {
    overlay("review:\n  reviewer_app: from-file\n");
    expect(reviewerApp()).toBe("from-file");
    expect(reviewerLabel()).toBe("'from-file'");
    process.env.DRIVE_PR_REVIEWER_APP = "from-env";
    expect(reviewerApp()).toBe("from-env");
  });

  it("with an app, only that app's check and bot login are the reviewer's", () => {
    overlay('review:\n  reviewer_app: rev\n  bots: ["other[bot]"]\n');
    expect(isReviewerCheck(run("rev"))).toBe(true);
    expect(isReviewerCheck(run("github-actions"))).toBe(false);
    expect(isReviewerLogin("rev[bot]")).toBe(true);
    expect(isReviewerLogin("other[bot]")).toBe(false);
  });

  it("without an app, the check name decides and the sticky author must be a declared bot", () => {
    overlay(
      'review:\n  bots: ["rev[bot]"]\n  reviewer_check_pattern: "^ai[ _-]?review(\\\\s*\\\\(.+\\\\))?$"\n',
    );
    expect(reviewerApp()).toBe("");
    expect(reviewerLabel()).toBe("the AI reviewer");
    expect(isReviewerCheck(run("anything"))).toBe(true);
    expect(isReviewerCheck(run("anything", "lint"))).toBe(false);
    expect(isReviewerLogin("rev[bot]")).toBe(true);
    expect(isReviewerLogin("someone")).toBe(false);
    expect(isReviewerLogin("")).toBe(false);
  });

  it("a reviewer is expected only where the repository or the environment names one", () => {
    overlay('review:\n  bots: ["rev[bot]"]\n');
    expect(reviewerExpected()).toBe(false);
    overlay("review:\n  reviewer_app: rev\n");
    expect(reviewerExpected()).toBe(true);
    overlay('review:\n  reviewer_check_pattern: "^Bot review$"\n');
    expect(reviewerExpected()).toBe(true);
    overlay("review: {}\n");
    process.env.DRIVE_PR_REVIEWER_APP = "from-env";
    expect(reviewerExpected()).toBe(true);
    delete process.env.DRIVE_PR_REVIEWER_APP;
    process.env.DRIVE_PR_REVIEWER_CHECK = "^env$";
    expect(reviewerExpected()).toBe(true);
    process.env.DRIVE_PR_REVIEWER_CHECK = " ";
    expect(reviewerExpected()).toBe(false);
  });

  it("where no reviewer is named, a reviewer-shaped check is an ordinary check", () => {
    overlay('review:\n  bots: ["rev[bot]"]\n');
    expect(isReviewerCheck(run("anything"))).toBe(false);
    expect(isReviewerCheck(run("github-actions"))).toBe(false);
  });

  it("a repository with no configuration file drives on the defaults", () => {
    process.env.JIG_OVERLAY = join(dir, "absent.yaml");
    expect(reviewerApp()).toBe("");
    expect(reviewerExpected()).toBe(false);
    expect(validationPlanCommand()).toBeUndefined();
    expect(reviewsDrafts()).toBeUndefined();
  });

  it("a field of the wrong type is an error, not a default", () => {
    overlay("drive:\n  reviews_drafts: sometimes\n");
    expect(() => reviewsDrafts()).toThrow("drive.reviews_drafts");
    overlay("drive:\n  validation_plan_command: 3\n");
    expect(() => validationPlanCommand()).toThrow(
      "drive.validation_plan_command",
    );
  });
});

describe("CI repair control plane", () => {
  it("takes a supplied trusted overlay over the working-tree repair skill", () => {
    overlay("ci:\n  repair_skill: untrusted-repair\n");
    expect(
      ciRepairSkillSetting(() => ({ ci: { repair_skill: "base-repair" } })),
    ).toEqual({ ok: true, value: "base-repair" });
  });

  it("fails closed when a driver could not read its trusted base policy", () => {
    overlay("ci:\n  repair_skill: untrusted-repair\n");
    expect(ciRepairPolicyOverlay()).toEqual({
      ci: { repair_skill: "untrusted-repair" },
    });

    process.env.DRIVE_PR_TARGET = "999";
    process.env.DRIVE_PR_POLICY_BASE = "";
    process.env.DRIVE_PR_POLICY_BASE_UNREADABLE = "1";
    expect(() => ciRepairPolicyOverlay()).toThrow(
      "the base branch's configuration cannot be read",
    );
  });

  it("uses the trusted integration snapshot instead of a stacked base", () => {
    const repo = join(dir, "stacked-policy");
    mkdirSync(join(repo, ".config"), { recursive: true });
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], {
        cwd: repo,
        env: {
          PATH: process.env.PATH ?? "",
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@example.test",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@example.test",
        },
      });
      expectSpawnExit(result, 0, `git ${args[0]}`);
      return result;
    };
    git("init", "-q");
    writeFileSync(
      join(repo, ".config/jig.yaml"),
      "ci:\n  repair_skill: integration-repair\n",
    );
    git("add", ".config/jig.yaml");
    git("commit", "-qm", "integration policy");
    const integration = git("rev-parse", "HEAD").stdout.toString().trim();
    writeFileSync(
      join(repo, ".config/jig.yaml"),
      "ci:\n  repair_skill: untrusted-lower-repair\n",
    );
    git("commit", "-am", "lower policy", "-q");
    process.env.JIG_CONSUMER_ROOT = repo;
    process.env.DRIVE_PR_TARGET = "999";
    process.env.DRIVE_PR_POLICY_BASE = git("rev-parse", "HEAD")
      .stdout.toString()
      .trim();
    process.env.DRIVE_PR_POLICY_BOUND = integration;

    expect(ciRepairPolicyOverlay()).toEqual({
      ci: { repair_skill: "integration-repair" },
    });

    process.env.JIG__CI__REPAIR_SKILL = "host-repair";
    expect(ciRepairPolicyOverlay()).toEqual({
      ci: { repair_skill: "host-repair" },
    });
    delete process.env.JIG__CI__REPAIR_SKILL;

    process.env.DRIVE_PR_POLICY_BOUND = "not-a-commit";
    expect(() => ciRepairPolicyOverlay()).toThrow(
      "the integration branch's configuration cannot be read",
    );
  });
});

describe("base branch and catalog", () => {
  it("reads repository.base_branch, and the environment overrides it", async () => {
    overlay("repository:\n  base_branch: trunk\n");
    expect(await baseBranch(dir)).toBe("trunk");
    process.env.DRIVE_PR_BASE_BRANCH = "main";
    expect(await baseBranch(dir)).toBe("main");
  });

  it("resolves the catalog path against the repository root", () => {
    overlay("drive:\n  change_areas_catalog: tools/catalog.yaml\n");
    expect(changeAreasCatalogPath("/repo")).toBe(
      join("/repo", "tools", "catalog.yaml"),
    );
    overlay("repository: {}\n");
    expect(changeAreasCatalogPath("/repo")).toBeUndefined();
  });
});

describe("reviewer protocol", () => {
  it("reads the reviewer polling ceiling", () => {
    overlay("review:\n  reviewer_poll_max_seconds: 90\n");
    expect(reviewerPollMaxSeconds()).toBe(90);
  });
  it("defaults to the AI review check and its markers", () => {
    overlay("review:\n  bots: []\n");
    expect(reviewerCheckPattern()).toBe("^ai[ _-]?review(\\s*\\(.+\\))?$");
    expect(stickyMarker()).toBe("<!-- ai-code-review -->");
    expect(reviewedShaMarker()).toBe("ai-reviewed-sha");
    expect(skipNoticeMarker()).toBe("ai-review-skip-notice");
  });

  it("reads the configuration file, and the environment overrides it", () => {
    overlay(
      'review:\n  reviewer_check_pattern: "^Bot review$"\n  sticky_marker: "<!-- bot -->"\n  reviewed_sha_marker: bot-sha\n  skip_notice_marker: bot-skip\n',
    );
    expect(reviewerCheckPattern()).toBe("^Bot review$");
    expect(stickyMarker()).toBe("<!-- bot -->");
    expect(reviewedShaMarker()).toBe("bot-sha");
    expect(skipNoticeMarker()).toBe("bot-skip");
    process.env.DRIVE_PR_REVIEWER_CHECK = "^env$";
    process.env.DRIVE_PR_STICKY_MARKER = "<!-- env -->";
    process.env.DRIVE_PR_SHA_MARKER = "env-sha";
    process.env.DRIVE_PR_SKIP_NOTICE_MARKER = "env-skip";
    expect(reviewerCheckPattern()).toBe("^env$");
    expect(stickyMarker()).toBe("<!-- env -->");
    expect(reviewedShaMarker()).toBe("env-sha");
    expect(skipNoticeMarker()).toBe("env-skip");
  });

  it("a known reviewer app brings its check name and evidence", () => {
    overlay("review:\n  reviewer_app: coderabbitai\n");
    expect(reviewerCheckPattern()).toBe("^CodeRabbit$");
    expect(reviewerEvidence()).toBe("review_object");
    expect(reviewerEvidenceProblem()).toBeNull();
    expect(isReviewerLogin("coderabbitai[bot]")).toBe(true);
    overlay(
      'review:\n  reviewer_app: coderabbitai\n  reviewer_check_pattern: "^Own$"\n',
    );
    expect(reviewerCheckPattern()).toBe("^Own$");
    overlay("review:\n  reviewer_app: rev\n");
    expect(reviewerCheckPattern()).toBe("^ai[ _-]?review(\\s*\\(.+\\))?$");
    expect(reviewerEvidence()).toBe("sticky");
  });

  it("reads review.reviewer_evidence, and the environment overrides it", () => {
    overlay(
      "review:\n  reviewer_app: rev\n  reviewer_evidence: review_object\n",
    );
    expect(reviewerEvidence()).toBe("review_object");
    process.env.DRIVE_PR_REVIEWER_EVIDENCE = "sticky";
    expect(reviewerEvidence()).toBe("sticky");
    delete process.env.DRIVE_PR_REVIEWER_EVIDENCE;
    overlay("review:\n  reviewer_app: rev\n  reviewer_evidence: comments\n");
    expect(() => reviewerEvidence()).toThrow("review.reviewer_evidence");
  });

  it("names the evidence the drive could not read", () => {
    overlay(
      "review:\n  reviewer_app: coderabbitai\n  reviewer_evidence: sticky\n",
    );
    expect(reviewerEvidenceProblem()).toContain("submits pull-request reviews");
    overlay(
      'review:\n  reviewer_check_pattern: "^Bot$"\n  reviewer_evidence: review_object\n',
    );
    expect(reviewerEvidenceProblem()).toContain("no review.reviewer_app");
    overlay("review:\n  reviewer_evidence: review_object\n");
    expect(reviewerEvidenceProblem()).toBeNull();
  });

  /** The list, or the refusal, `draftSkippingReviewers()` gives in a clean subprocess. */
  function skippers(
    commits: { base?: string; bound?: string },
    extra: Record<string, string> = {},
    read = "draftSkippingReviewers()",
    checkout = "review:\n  draft_skipping_reviewers: []\n",
  ): string {
    const git = (cwd: string, ...args: string[]) =>
      Bun.spawnSync(["git", ...args], {
        cwd,
        env: {
          PATH: process.env.PATH ?? "",
          HOME: dir,
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@t",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@t",
        },
      })
        .stdout.toString()
        .trim();
    const repo = join(dir, `repo-${Math.random()}`);
    mkdirSync(repo);
    git(repo, "init", "-q");
    const commit = (yaml: string | undefined): string => {
      mkdirSync(join(repo, ".config"), { recursive: true });
      if (yaml === undefined)
        rmSync(join(repo, ".config/jig.yaml"), { force: true });
      else writeFileSync(join(repo, ".config/jig.yaml"), yaml);
      git(repo, "add", "-A");
      git(repo, "commit", "-q", "--allow-empty", "-m", "c");
      return git(repo, "rev-parse", "HEAD");
    };
    const env: Record<string, string> = {
      PATH: process.env.PATH ?? "",
      HOME: dir,
      JIG_CONSUMER_ROOT: repo,
      ...extra,
    };
    if (commits.bound !== undefined)
      env.DRIVE_PR_POLICY_BOUND = commit(commits.bound);
    if (commits.base !== undefined)
      env.DRIVE_PR_POLICY_BASE = commit(commits.base);
    commit(checkout);
    const r = Bun.spawnSync(
      [
        process.execPath,
        "-e",
        `import { renameSync } from "node:fs";
import { draftSkippingReviewers, draftSkippingReviewersFor, lastReadDraftSkippingReviewers } from ${JSON.stringify(join(import.meta.dir, "../../../plugin/shared/drive/overlay.ts"))};
try { console.log(JSON.stringify(${read})); } catch (e) { console.log(String(e)); }`,
      ],
      { cwd: repo, env },
    );
    return r.stdout.toString().trim();
  }

  it("reads review.draft_skipping_reviewers from the base commit, never the checkout's own file", () => {
    expect(skippers({ base: "review: {}\n" })).toBe("[]");
    expect(
      skippers({
        base: "review:\n  draft_skipping_reviewers: [coderabbitai]\n",
      }),
    ).toBe('["coderabbitai"]');
    expect(
      skippers({ base: "review:\n  draft_skipping_reviewers: [a, a]\n" }),
    ).toContain("review.draft_skipping_reviewers");
  });

  it("ignores the environment and a user layer, standalone or in a driver pass", () => {
    const base = "review: {}\n";
    expect(
      skippers(
        { base },
        { JIG__REVIEW__DRAFT_SKIPPING_REVIEWERS: "[coderabbitai]" },
      ),
    ).toBe("[]");
    expect(
      skippers({ base }, { DRIVE_PR_TARGET: "1", JIG_OVERLAY: join(dir, "x") }),
    ).toBe("[]");
  });

  it("refuses when no base commit is named or the base's review section is not a mapping", () => {
    expect(skippers({})).toContain("the base branch's configuration");
    expect(skippers({ base: "review: false\n" })).toContain(
      "must be a mapping",
    );
    expect(skippers({ base: "review: []\n" })).toContain("must be a mapping");
  });

  it("answers a drive's unreadable base with the list it last read, else its user or environment layers", () => {
    const list = (...apps: string[]) =>
      `review:\n  draft_skipping_reviewers: [${apps.join(", ")}]\n`;
    const read = (
      commits: { base?: string; bound?: string },
      lastRead: string[] | null,
      own = list("checkout"),
      extra: Record<string, string> = {},
    ) =>
      skippers(
        commits,
        extra,
        `draftSkippingReviewersFor(${JSON.stringify(lastRead)})`,
        own,
      );
    // Readable: the base alone, whatever was read before or is checked out.
    expect(read({ base: "review: {}\n" }, ["earlier"])).toBe(
      '{"apps":[],"unreadable":null,"trusted":true}',
    );
    // Unreadable: a checkout that names nobody cannot empty a list read before.
    expect(read({}, ["earlier"], list())).toMatch(
      /^\{"apps":\["earlier"\],"unreadable":"the base branch's configuration cannot be read/,
    );
    expect(read({}, ["earlier"], list())).toContain('"trusted":true');
    // The pull request's checkout never answers an unreadable base.
    expect(read({}, null)).toContain('"apps":[]');
    expect(read({}, null)).toContain('"trusted":false');
    expect(read({}, null, list("own"))).not.toContain("own");
    expect(read({}, null, list("own"))).toContain('"trusted":false');
    // A user or environment layer the drive runs under stands in.
    const env = { JIG__REVIEW__DRAFT_SKIPPING_REVIEWERS: "[own]" };
    expect(read({}, null, list(), env)).toContain('"apps":["own"]');
    expect(read({}, null, list(), env)).toContain('"trusted":true');
    // A branch that did read still counts when the other does not.
    const half = read({ bound: list("bound") }, null, list(), env);
    expect(half).toContain('"apps":["bound","own"]');
    expect(half).toContain("the base branch's configuration cannot be read");
    expect(half).toContain('"trusted":true');
    const bare = read({ bound: list("bound") }, null, list());
    expect(bare).toContain('"apps":["bound"]');
    expect(bare).toContain('"trusted":false');
    // A malformed list is never answered by another.
    expect(read({ base: list("a", "a") }, ["earlier"])).toContain(
      "must be a list of distinct",
    );
    expect(
      read({}, null, list(), {
        JIG__REVIEW__DRAFT_SKIPPING_REVIEWERS: "[a, a]",
      }),
    ).toContain("must be a list of distinct");
  });

  it("answers an unreadable base with the drive's last whole read after a failed policy refresh", () => {
    const list = (apps: string[]) =>
      `review:\n  draft_skipping_reviewers: [${apps.join(", ")}]\n`;
    const result = JSON.parse(
      skippers(
        { base: list(["coderabbitai"]) },
        {},
        `(() => {
          const cwd = process.cwd();
          const before = draftSkippingReviewersFor(
            lastReadDraftSkippingReviewers("3388"),
            "3388",
          );
          process.env.DRIVE_PR_POLICY_BASE = "";
          delete process.env.DRIVE_PR_POLICY_BOUND;
          const last = lastReadDraftSkippingReviewers("3388");
          const after = draftSkippingReviewersFor(last, "3388");
          const otherPr = lastReadDraftSkippingReviewers("3389");
          const base = process.env.DRIVE_PR_POLICY_BASE;
          process.env.DRIVE_PR_POLICY_BASE = "f".repeat(40);
          const otherCommit = draftSkippingReviewersFor(
            lastReadDraftSkippingReviewers("3388"),
            "3388",
          );
          process.env.DRIVE_PR_POLICY_BASE = base;
          process.env.JIG_CONSUMER_ROOT = cwd + "-other";
          const otherRoot = lastReadDraftSkippingReviewers("3388");
          return { before, after, last, otherPr, otherCommit, otherRoot };
        })()`,
        list([]),
      ),
    );
    expect(result.before.apps).toEqual(["coderabbitai"]);
    expect(result.before.unreadable).toBeNull();
    expect(result.last).toEqual(["coderabbitai"]);
    expect(result.after.apps).toEqual(["coderabbitai"]);
    expect(result.after.trusted).toBe(true);
    expect(result.after.unreadable).toContain("cannot be read");
    expect(result.otherPr).toBeNull();
    expect(result.otherCommit.apps).toEqual(["coderabbitai"]);
    expect(result.otherCommit.trusted).toBe(true);
    expect(result.otherRoot).toBeNull();
  });

  it("keeps the last whole reads bounded in one process", () => {
    const list = (apps: string[]) =>
      `review:\n  draft_skipping_reviewers: [${apps.join(", ")}]\n`;
    const result = JSON.parse(
      skippers(
        { base: list(["coderabbitai"]) },
        {},
        `(() => {
          for (let pr = 1; pr <= 17; pr += 1)
            draftSkippingReviewersFor(null, String(pr));
          return {
            first: lastReadDraftSkippingReviewers("1"),
            last: lastReadDraftSkippingReviewers("17"),
          };
        })()`,
        list([]),
      ),
    );
    expect(result.first).toBeNull();
    expect(result.last).toEqual(["coderabbitai"]);
  });

  it("adds a stacked layer's list to the integration branch's, never removing from it", () => {
    expect(
      skippers({
        bound: "review:\n  draft_skipping_reviewers: [coderabbitai]\n",
        base: "review:\n  draft_skipping_reviewers: []\n",
      }),
    ).toBe('["coderabbitai"]');
    expect(
      skippers({
        bound: "review:\n  draft_skipping_reviewers: [coderabbitai]\n",
        base: "review:\n  draft_skipping_reviewers: [other]\n",
      }),
    ).toBe('["coderabbitai","other"]');
  });
});

describe("CI policy settings", () => {
  it("are unset by default", () => {
    overlay("gates:\n  command: x\n");
    expect(requiredChecksSetting()).toBeUndefined();
    expect(ciHoldLabelSetting()).toBeUndefined();
  });

  it("read the required checks and the hold label", () => {
    overlay(
      'ci:\n  required_checks: [build, "lint · test"]\n  hold_label: "ci:hold"\n',
    );
    expect(requiredChecksSetting()).toEqual(["build", "lint · test"]);
    expect(ciHoldLabelSetting()).toBe("ci:hold");
  });

  it("accept an explicit empty list of required checks", () => {
    overlay("ci:\n  required_checks: []\n");
    expect(requiredChecksSetting()).toEqual([]);
  });

  it("refuse malformed values", () => {
    overlay("ci:\n  required_checks: build\n");
    expect(() => requiredChecksSetting()).toThrow("ci.required_checks");
    overlay('ci:\n  required_checks: ["", x]\n');
    expect(() => requiredChecksSetting()).toThrow("ci.required_checks");
    overlay("ci:\n  hold_label: 3\n");
    expect(() => ciHoldLabelSetting()).toThrow("ci.hold_label");
  });
});
