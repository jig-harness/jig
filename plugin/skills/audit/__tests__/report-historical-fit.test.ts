/**
 * Historical audit reports (and audits whose live branch tip could not be
 * verified) keep live repository-host facts, host-derived findings, and
 * declined host findings separate from the audited commit in both the HTML
 * sheet and Markdown copy, while verified current-tip audits keep the standard
 * sections.
 */
import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { renderReportHtml } from "../scripts/report/html.ts";
import { renderReportMarkdown } from "../scripts/report/markdown.ts";
import { parseFit } from "../scripts/report/source.ts";
import {
  cleanEnv,
  commitFiles,
  fakeGh,
  git,
  runScript,
  scratchRepo,
  withPath,
} from "./helpers.ts";
import { COMMIT, reportInput } from "./report-fixtures.ts";

const TIP_COMMIT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHORT_AUDITED = COMMIT.slice(0, 7);

function inputWithFit(
  overrides: Record<string, unknown>,
  name = "case.fit.json",
) {
  const base = reportInput();
  return {
    ...base,
    fit: parseFit(
      {
        file: ".config/jig.yaml",
        configured: false,
        forge: "checked",
        facts: {},
        findings: base.fit?.findings ?? [],
        declined: [],
        ...overrides,
      },
      name,
    ),
  };
}

function runOnlineFit(branchAnswer?: string): {
  observed_at?: string;
  observed_forge_commit?: string;
  observed_commit?: string;
} {
  const root = scratchRepo({ "README.md": "v1\n" });
  try {
    const localTip = commitFiles(root, { "README.md": "v2\n" }, "local");
    git(root, "update-ref", "refs/remotes/origin/main", localTip);
    git(
      root,
      "symbolic-ref",
      "refs/remotes/origin/HEAD",
      "refs/remotes/origin/main",
    );
    const answers: Record<string, string> = {
      "repo view": JSON.stringify({
        nameWithOwner: "example/web",
        defaultBranchRef: { name: "main" },
        deleteBranchOnMerge: false,
      }),
      "branches/main/protection": "!HTTP 404: Not Found",
      "rules/branches/main": "[]",
      "pr list --base": "[]",
      "pr list --state open": "[]",
      "label list": "[]",
    };
    if (branchAnswer !== undefined)
      answers["api repos/example/web/branches/main"] = branchAnswer;
    const bin = fakeGh(root, answers);
    const res = runScript(
      "config-fit.ts",
      ["--json"],
      root,
      cleanEnv({ PATH: withPath(bin) }),
    );
    expectSpawnExit(
      { exitCode: res.code, stdout: res.out, stderr: res.err },
      0,
      "config-fit.ts --json",
    );
    return JSON.parse(res.out) as {
      observed_at?: string;
      observed_forge_commit?: string;
      observed_commit?: string;
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function expectSeparatedInBoth(
  input: ReturnType<typeof inputWithFit>,
  heading: string,
  expectedNote: string,
  liveIds: readonly string[],
) {
  const md = renderReportMarkdown(input);
  const liveIdxMd = md.indexOf(`### ${heading}`);
  expect(liveIdxMd).toBeGreaterThan(-1);
  expect(md).toContain(expectedNote);
  for (const id of liveIds) {
    expect(md.slice(0, liveIdxMd)).not.toContain(`config/${id}`);
    expect(md.slice(liveIdxMd)).toContain(`config/${id}`);
  }

  const html = renderReportHtml(input);
  const liveIdxHtml = html.indexOf(`<h3 class="sev-h">${heading}</h3>`);
  expect(liveIdxHtml).toBeGreaterThan(-1);
  expect(html).toContain(expectedNote);
  for (const id of liveIds) {
    expect(html.slice(0, liveIdxHtml)).not.toContain(`config/${id}`);
    expect(html.slice(liveIdxHtml)).toContain(`config/${id}`);
  }
  return { md, html };
}

describe("historical and unverified live fit observations", () => {
  test("separates live host findings, reviewer findings, facts, and declined findings in HTML and Markdown when observed_forge_commit differs", () => {
    const base = reportInput();
    const hostFindings = [
      {
        id: "fact:no-required-checks",
        severity: "info",
        message:
          "main is unprotected, so a push can land without a pull request",
      },
      {
        id: "contradiction:review.reviewer",
        severity: "warning",
        message:
          "review.reviewer_app did not post on recent merged pull requests",
      },
      {
        id: "contradiction:review.reviewer-unnamed",
        severity: "warning",
        message:
          "AI review ran on recent merged pull requests while no reviewer is named",
      },
    ];
    const hostDeclined = [
      {
        finding: {
          id: "contradiction:delete-branch-on-merge",
          severity: "warning",
          message: "deleteBranchOnMerge is off",
        },
        reason: "Kept off on purpose.",
        revisit_when: "the team enables auto-delete",
      },
      {
        finding: {
          id: "contradiction:review.reviewer-unnamed",
          severity: "warning",
          message: "unnamed reviewer check observed on recent pull requests",
        },
        reason: "Evaluated separately.",
        revisit_when: "the reviewer is promoted",
      },
    ];
    const historical = inputWithFit(
      {
        observed_at: "2026-11-28",
        observed_forge_commit: TIP_COMMIT,
        facts: {
          integration_branch: "main",
          branch_protection: "requires gates",
          required_checks: "gates",
          contributors: "4 people in the last 90 days",
        },
        findings: [...(base.fit?.findings ?? []), ...hostFindings],
        declined: hostDeclined,
      },
      "historical.fit.json",
    );

    const expectedNote = `Observed from the live repository host on 2026-11-28 at aaaaaaa, not at the audited commit ${SHORT_AUDITED}: these reflect current host settings, not historical enforcement.`;
    const { md, html } = expectSeparatedInBoth(
      historical,
      "Live host observations (current, not historical)",
      expectedNote,
      [
        "fact:no-required-checks",
        "contradiction:review.reviewer",
        "contradiction:review.reviewer-unnamed",
        "contradiction:delete-branch-on-merge",
      ],
    );
    expect(md).toContain(
      "### Facts\n\n- contributors: 4 people in the last 90 days",
    );
    expect(md).toContain("- branch\\_protection: requires gates");
    expect(html).toContain(
      '<h3 class="sev-h">Facts</h3><dl class="kv"><dt>contributors</dt>',
    );
    expect(html).toContain("<dt>required_checks</dt><dd>gates</dd>");
  });

  test("preserves unknown provenance when observed_forge_commit is missing, including legacy observed_commit and unchecked forge with live tracker findings", () => {
    const base = reportInput();
    const expectedNote = `Observed from the live repository host on ${base.record.date}, but the live branch tip could not be verified against audited commit ${SHORT_AUDITED}: treat these as live host settings, not confirmed historical enforcement.`;

    const missingTip = inputWithFit(
      {
        observed_at: base.record.date,
        facts: { branch_protection: "none" },
        findings: [
          {
            id: "fact:no-required-checks",
            severity: "info",
            message: "main is unprotected",
          },
        ],
      },
      "unverified.fit.json",
    );
    expectSeparatedInBoth(
      missingTip,
      "Live host observations (branch tip unverified)",
      expectedNote,
      ["fact:no-required-checks"],
    );

    // Saved fit from an older producer whose local observed_commit matches the audited commit.
    const legacySameSha = inputWithFit(
      {
        observed_at: base.record.date,
        observed_commit: base.record.commit,
        facts: { branch_protection: "requires gates" },
        findings: [
          {
            id: "contradiction:review.reviewer",
            severity: "warning",
            message:
              "named reviewer did not post on recent merged pull requests",
          },
        ],
      },
      "legacy-same-sha.fit.json",
    );
    expectSeparatedInBoth(
      legacySameSha,
      "Live host observations (branch tip unverified)",
      expectedNote,
      ["contradiction:review.reviewer"],
    );

    // Forge discovery failed (`forge: "unchecked"`), but trackerCheck ran independently and produced live findings.
    const trackerOnlyLive = inputWithFit(
      {
        forge: "unchecked",
        observed_at: base.record.date,
        facts: {},
        findings: [
          {
            id: "unchecked:forge",
            severity: "info",
            message: "the forge could not be read",
          },
          {
            id: "info:issue_tracker.pool_scope",
            severity: "info",
            message: "open population: 12 issues in the project",
          },
        ],
      },
      "tracker-only-live.fit.json",
    );
    expectSeparatedInBoth(
      trackerOnlyLive,
      "Live host observations (branch tip unverified)",
      expectedNote,
      ["unchecked:forge", "info:issue_tracker.pool_scope"],
    );

    // Saved fit without observed_at and without observed_forge_commit uses the undated unverified note.
    const undatedUnverified = inputWithFit(
      {
        observed_commit: base.record.commit,
        facts: { branch_protection: "none" },
        findings: [
          {
            id: "fact:no-required-checks",
            severity: "info",
            message: "main is unprotected",
          },
        ],
      },
      "undated-unverified.fit.json",
    );
    expectSeparatedInBoth(
      undatedUnverified,
      "Live host observations (branch tip unverified)",
      `Observed from the live repository host, but the live branch tip could not be verified against audited commit ${SHORT_AUDITED}: treat these as live host settings, not confirmed historical enforcement.`,
      ["fact:no-required-checks"],
    );
  });

  test("keeps facts and findings under standard headings when observed_forge_commit matches record.commit on the same date, or for same-day offline local facts", () => {
    const base = reportInput();
    const currentTip = inputWithFit(
      {
        observed_at: base.record.date,
        observed_forge_commit: base.record.commit,
        facts: {
          integration_branch: "main",
          branch_protection: "requires gates",
        },
        findings: [
          {
            id: "fact:no-required-checks",
            severity: "info",
            message: "main is unprotected",
          },
        ],
      },
      "current-tip.fit.json",
    );

    expect(renderReportMarkdown(currentTip)).not.toContain(
      "Live host observations",
    );
    expect(renderReportHtml(currentTip)).not.toContain(
      "Live host observations",
    );
    expect(renderReportMarkdown(currentTip)).toContain(
      "### Facts\n\n- integration\\_branch: main\n- branch\\_protection: requires gates",
    );

    const offlineLocal = inputWithFit(
      {
        forge: "offline",
        observed_at: base.record.date,
        facts: {
          integration_branch: "main",
          behind_integration_branch:
            "0 commit(s) of origin/main not in HEAD, as of the last fetch",
        },
        findings: [
          {
            id: "unchecked:offline",
            severity: "info",
            message: "offline: host and tracker are unchecked",
          },
        ],
      },
      "offline-local.fit.json",
    );
    expect(renderReportMarkdown(offlineLocal)).not.toContain(
      "Live host observations",
    );
  });

  test("triggers historical labeling for a later observed_at, differing legacy observed_commit, or non-zero behind_integration_branch", () => {
    const laterDate = inputWithFit(
      {
        observed_at: "2026-11-28",
        observed_commit: COMMIT,
        facts: { branch_protection: "requires lint" },
      },
      "later-date.fit.json",
    );
    expect(renderReportMarkdown(laterDate)).toContain(
      `Observed from the live repository host on 2026-11-28, not at the audited commit ${SHORT_AUDITED}`,
    );

    const legacyDiffSha = inputWithFit(
      {
        observed_commit: TIP_COMMIT,
        facts: { branch_protection: "requires lint" },
      },
      "legacy-diff-sha.fit.json",
    );
    expect(renderReportMarkdown(legacyDiffSha)).toContain(
      `Observed from the live repository host at aaaaaaa, not at the audited commit ${SHORT_AUDITED}`,
    );

    const behindTip = inputWithFit(
      {
        facts: {
          branch_protection: "requires lint",
          behind_integration_branch:
            "3 commit(s) of origin/main not in HEAD, as of the last fetch",
        },
      },
      "behind.fit.json",
    );
    expect(renderReportMarkdown(behindTip)).toContain(
      `Observed from the live repository host, not at the audited commit ${SHORT_AUDITED}`,
    );
  });

  test("parseFit rejects malformed observed_at, observed_forge_commit, and observed_commit values", () => {
    expect(() =>
      inputWithFit({ observed_at: "not-a-date" }, "bad-date.json"),
    ).toThrow(/observed_at must be a calendar date/);
    expect(() =>
      inputWithFit({ observed_forge_commit: "xyz" }, "bad-forge-commit.json"),
    ).toThrow(/observed_forge_commit must be a commit hash/);
    expect(() =>
      inputWithFit({ observed_commit: "xyz" }, "bad-commit.json"),
    ).toThrow(/observed_commit must be a commit hash/);
  });

  test("config-fit records observed_forge_commit when available and leaves it unset when unverified", () => {
    const verified = runOnlineFit(
      JSON.stringify({ protected: false, commit: { sha: TIP_COMMIT } }),
    );
    expect(verified.observed_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(verified.observed_forge_commit).toBe(TIP_COMMIT);
    expect(verified.observed_commit).toBeUndefined();

    const unverified = runOnlineFit("!HTTP 403: forbidden");
    expect(unverified.observed_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(unverified.observed_forge_commit).toBeUndefined();
    expect(unverified.observed_commit).toBeUndefined();
  });
});
