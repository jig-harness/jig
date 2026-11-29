/**
 * The audit sheet for a repository whose pull requests only people review:
 * under the Team/Standard profile, M7's automated-reviewer criteria are gaps
 * to close, never practices the repository's shape rules out.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";
import { renderReportMarkdown } from "../scripts/report/markdown.ts";
import { mapRows, targetsOf } from "../scripts/report/model.ts";
import { noProfile, recordText, reportInput } from "./report-fixtures.ts";

/** The Standard criteria a missing automated reviewer leaves unmet. */
const REVIEWER = [
  "M7/automated-reviewer-comment-only-with-bar",
  "M7/automated-review-source-independent",
];

const input = reportInput({
  record: recordText(["profile: team-standard"]),
  source: (s) => {
    noProfile(s);
    (s.recommendations as unknown[]).push({
      id: "R9",
      refs: [...REVIEWER],
      title: "Add an automated pull-request reviewer",
      finding: "No automated reviewer reviews pull requests.",
      action: "Install one comment-only and write down its precision bar.",
      evidence: ["no reviewer wiring in .github/workflows"],
      leverage: "high",
      effort: "small",
      quick_win: false,
    });
  },
});
const m7 = mapRows(input, targetsOf(input)).find(
  (r) => r.module.module === "M7",
);
const cell = (key: string) => m7?.cells.find((c) => c.criterion.key === key);

function expectSnippets(
  text: string,
  expected: { include: readonly string[]; exclude?: readonly string[] },
): void {
  for (const snippet of expected.include) expect(text).toContain(snippet);
  for (const snippet of expected.exclude ?? [])
    expect(text).not.toContain(snippet);
}

const SURVEY4_REQUIRED = [
  "`absent`, never",
  "When examined",
  "a draft's unexamined criteria stay as they are",
  "the audit time when the audited revision is the current tip",
  "`--at HEAD` on the current integration tip is not historical and keeps the audit time as its observation time",
  "whichever branch they target",
  "in the 90 days before the observation time",
  "Count only activity timestamped within that 90-day window",
  "review-related check results — check runs and equivalent forge status records — attributed to a named app, or a commit status whose publisher/creator or governing workflow corroborates that the reviewer actually ran; a caller-supplied status context label alone is not enough",
  "reading complete, paginated check-run history (all runs, not a latest-only filter) and complete, paginated per-record commit-status history through the 90-day observation window",
  "relied on a latest-only or unpaginated check-run or commit-status view that cannot establish complete history through the observation window",
  "Distinguish three states of missing host activity evidence",
  "routine turnover of ephemeral intermediate revisions",
  "materially unretained host history",
  "ties a known reviewer trace to an unretained revision and that missing record could still change a required criterion's exact rung",
  "no independent evidence ties a reviewer trace to an unretained revision, routine turnover of ephemeral intermediate revisions alone does not make the census incomplete",
  "that surviving record is sufficient to establish the active reviewers (or `absent` when none appear)",
  "unavailable governing evidence applicable at the observation time for a confirmed reviewer",
  "decide whether live governing evidence applies from the audited revision and observation time, not from whether `--at` or `# snapshot:` was used",
  "never substitute current live hosted-app settings or current live branch-protection and required-check facts (including `fit.json`'s live forge facts)",
  "branch-protection and ruleset rules visible only to an administrator",
  "opened by `--examine-all`",
  "preserve and report the independently established observations",
  "leave that criterion unresolved, and stop to report the audit incomplete",
  "unchecked channel, materially unretained host history, or unavailable or unretained-for-observation-time reviewer configuration or enforcement",
  "Only where confirmed observations already fix the criterion's exact rung",
  "a confirmed in-scope reviewer is already proven `absent` from readable evidence applicable at the observation time",
  "never guessing `absent` for a confirmed reviewer whose unreadable or historically unretained settings could satisfy the criterion",
] as const;

const SURVEY4_FORBIDDEN = [
  "Ignore PRs",
  "targeting any branch, not only",
  "by a named app or reviewer context",
  "a confirmed reviewer already fails the criterion",
  "for either kind of missing evidence — an unchecked channel or unretained host history",
] as const;

const PREAMBLE_REQUIRED = [
  "review-related check results — check runs and equivalent forge status records — attributed to a named app, or a commit status whose publisher/creator or governing workflow corroborates that the reviewer actually ran; a caller-supplied status context label alone is not enough",
  "`fit.json` reads current live host settings, which apply only when the audited revision is the current integration tip",
  "Decide whether live host settings apply from the audited revision and observation time, not from whether `--at` or `# snapshot:` was used",
  "do not treat live settings as historical enforcement",
] as const;

const SURVEY3_REQUIRED = [
  "Decide whether live repository-host settings apply from the audited revision and observation time",
  "even via `--at HEAD`",
  "When auditing an older revision whose observation time is that commit's date",
  "never credit live protection, ruleset, required-check, review, conversation-resolution or bypass facts from `fit.json`",
] as const;

const SKILL_REQUIRED = [
  "materially unretained host history including a known reviewer trace on an unretained revision as distinguished from routine turnover alone of ephemeral intermediate revisions in survey 4",
  "unavailable governing evidence applicable at the observation time for a confirmed reviewer",
  "missing historical settings in a historical audit even when current live settings or `fit.json` are readable",
  "preserve and report the confirmed observations, close any unchecked channel or readable gap yourself",
  "only where confirmed observations already fix the criterion's exact rung",
  "a confirmed in-scope reviewer already proven `absent` from readable evidence applicable at the observation time",
  "never guessing `absent` when unreadable or historically unretained settings could satisfy the criterion",
  "label them separately as live host observations",
] as const;

const CRITERIA_REQUIRED = [
  "review-related check results — check runs and equivalent forge status records — attributed to a named app, or a commit status whose publisher/creator or governing workflow corroborates that the reviewer actually ran; a caller-supplied status context label alone is not enough",
  "with none, this is absent",
  "with none, there is no reviewer whose source is independent: absent",
] as const;

describe("a repository with no automated reviewer, against Team/Standard", () => {
  test("the missing reviewer is an M7 gap, not ruled out by the shape", () => {
    expect(
      REVIEWER.map((key) => [key, cell(key)?.score, cell(key)?.gap]),
    ).toEqual(REVIEWER.map((key) => [key, "absent", true]));
    expect(m7?.naReason).toBeFalsy();
  });

  test("the fork-safety lint is a gap while no lint runs, though no workflow uses a privileged trigger", () => {
    const lint = cell("M7/pr-target-wiring-fork-safe");
    expect([lint?.score, lint?.gap]).toEqual(["absent", true]);
  });

  test("the Strict promotion criterion is scored absent too, beyond the target", () => {
    const promotion = cell("M7/reviewer-promotion-gated-on-measurement");
    expect([promotion?.score, promotion?.gap]).toEqual(["absent", false]);
  });

  test("a recommendation to add a reviewer covers the gap in the rendered report", () => {
    const md = renderReportMarkdown(input);
    expect(md).toContain("Add an automated pull-request reviewer");
    for (const key of REVIEWER) {
      expect(md).not.toMatch(
        new RegExp(
          `${key.split("/")[1]}\\*\\*: .*a gap no recommendation covers`,
        ),
      );
    }
  });

  test("the Markdown copy lists the reviewer as needed for the target", () => {
    const md = renderReportMarkdown(input);
    expect(md).toMatch(
      /\| \*\*automated-reviewer-comment-only-with-bar\*\*: .* \| \*\*absent\*\* \(needed for the target, not met yet[;)]/,
    );
  });

  test("the scoring guidance behind the scores enforces reviewer evidence, status history, and observation-time rules", () => {
    const root = fileURLToPath(new URL("../", import.meta.url));
    const norm = (rel: string) =>
      readFileSync(`${root}${rel}`, "utf8")
        .replace(/^>\s?/gm, "")
        .replace(/\s+/g, " ");

    expectSnippets(
      readFileSync(
        `${root}references/survey-prompts/04-review-learning-loop.md`,
        "utf8",
      ),
      { include: SURVEY4_REQUIRED, exclude: SURVEY4_FORBIDDEN },
    );
    expectSnippets(norm("references/survey-prompts/00-shared-preamble.md"), {
      include: PREAMBLE_REQUIRED,
      exclude: [
        "or reviewer context's",
        "historical audit (`--at` or `# snapshot:`)",
      ],
    });
    expectSnippets(
      norm("references/survey-prompts/03-automation-enforcement.md"),
      { include: SURVEY3_REQUIRED },
    );
    expectSnippets(readFileSync(`${root}SKILL.md`, "utf8"), {
      include: SKILL_REQUIRED,
      exclude: [
        "where confirmed observations already settle the score",
        "missing host evidence — an unchecked channel or unretained host history",
      ],
    });
    expectSnippets(
      readFileSync(`${root}criteria/M7-pr-lifecycle-review.yaml`, "utf8"),
      {
        include: CRITERIA_REQUIRED,
        exclude: ["by a named app or reviewer context"],
      },
    );
    const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));
    expectSnippets(
      readFileSync(
        `${repoRoot}modules/M7-pr-lifecycle-review/mappings.md`,
        "utf8",
      ),
      {
        include: [
          "check-runs?filter=all",
          "defaults to `filter=latest` independently of pagination",
          "latest 1,000 check suites",
          "/commits/{ref}/check-suites",
          "/check-suites/{check_suite_id}/check-runs?filter=all",
          "/commits/{ref}/statuses",
          "/merge_requests/{merge_request_iid}/pipelines",
          "/jobs?include_retried=true",
          "/trigger_jobs",
          "downstream_pipeline",
        ],
      },
    );
  });
});
