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
      observed_commit?: string;
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

describe("historical and unverified live fit observations", () => {
  test("separates live host findings, facts, and declined findings in HTML and Markdown when observed_commit differs", () => {
    const base = reportInput();
    const hostFinding = {
      id: "fact:no-required-checks",
      severity: "info",
      message: "main is unprotected, so a push can land without a pull request",
    };
    const hostDeclined = {
      finding: {
        id: "contradiction:delete-branch-on-merge",
        severity: "warning",
        message: "deleteBranchOnMerge is off",
      },
      reason: "Kept off on purpose.",
      revisit_when: "the team enables auto-delete",
    };
    const historical = inputWithFit(
      {
        observed_at: "2026-11-28",
        observed_commit: TIP_COMMIT,
        facts: {
          integration_branch: "main",
          branch_protection: "requires gates",
          required_checks: "gates",
          contributors: "4 people in the last 90 days",
        },
        findings: [...(base.fit?.findings ?? []), hostFinding],
        declined: [hostDeclined],
      },
      "historical.fit.json",
    );

    const expectedNote = `Observed from the live repository host on 2026-11-28 at aaaaaaa, not at the audited commit ${SHORT_AUDITED}: these reflect current host settings, not historical enforcement.`;
    const md = renderReportMarkdown(historical);
    const liveIdxMd = md.indexOf(
      "### Live host observations (current, not historical)",
    );
    expect(liveIdxMd).toBeGreaterThan(-1);
    expect(md.indexOf("config/fact:no-required-checks")).toBeGreaterThan(
      liveIdxMd,
    );
    expect(
      md.indexOf("config/contradiction:delete-branch-on-merge"),
    ).toBeGreaterThan(liveIdxMd);
    expect(md).toContain(
      "### Facts\n\n- contributors: 4 people in the last 90 days",
    );
    expect(md).toContain(expectedNote);
    expect(md).toContain("- branch\\_protection: requires gates");

    const html = renderReportHtml(historical);
    const liveIdxHtml = html.indexOf(
      '<h3 class="sev-h">Live host observations (current, not historical)</h3>',
    );
    expect(liveIdxHtml).toBeGreaterThan(-1);
    expect(html.indexOf("config/fact:no-required-checks")).toBeGreaterThan(
      liveIdxHtml,
    );
    expect(
      html.indexOf("config/contradiction:delete-branch-on-merge"),
    ).toBeGreaterThan(liveIdxHtml);
    expect(html).toContain(
      '<h3 class="sev-h">Facts</h3><dl class="kv"><dt>contributors</dt>',
    );
    expect(html).toContain(expectedNote);
    expect(html).toContain("<dt>required_checks</dt><dd>gates</dd>");
  });

  test("preserves unknown provenance when forge is checked on the same day without a verified observed_commit", () => {
    const base = reportInput();
    const unverified = inputWithFit(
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

    const expectedNote = `Observed from the live repository host on ${base.record.date}, but the live branch tip could not be verified against audited commit ${SHORT_AUDITED}: treat these as live host settings, not confirmed historical enforcement.`;
    const md = renderReportMarkdown(unverified);
    expect(md).toContain("### Live host observations (branch tip unverified)");
    expect(md).toContain(expectedNote);
    expect(md.indexOf("config/fact:no-required-checks")).toBeGreaterThan(
      md.indexOf("### Live host observations (branch tip unverified)"),
    );

    const html = renderReportHtml(unverified);
    expect(html).toContain(
      '<h3 class="sev-h">Live host observations (branch tip unverified)</h3>',
    );
    expect(html).toContain(expectedNote);
  });

  test("keeps facts and findings under standard headings when forge observed_commit matches record.commit on the same date", () => {
    const base = reportInput();
    const currentTip = inputWithFit(
      {
        observed_at: base.record.date,
        observed_commit: base.record.commit,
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
  });

  test("triggers historical labeling for a later observed_at or non-zero behind_integration_branch", () => {
    const laterDate = inputWithFit(
      {
        observed_at: "2026-11-28",
        facts: { branch_protection: "requires lint" },
      },
      "later-date.fit.json",
    );
    expect(renderReportMarkdown(laterDate)).toContain(
      `Observed from the live repository host on 2026-11-28, not at the audited commit ${SHORT_AUDITED}`,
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

  test("parseFit rejects malformed observed_at and observed_commit values", () => {
    expect(() =>
      inputWithFit({ observed_at: "not-a-date" }, "bad-date.json"),
    ).toThrow(/observed_at must be a calendar date/);
    expect(() =>
      inputWithFit({ observed_commit: "xyz" }, "bad-commit.json"),
    ).toThrow(/observed_commit must be a commit hash/);
  });

  test("config-fit records the forge live tip when available and leaves observed_commit unset when unverified", () => {
    const verified = runOnlineFit(
      JSON.stringify({ protected: false, commit: { sha: TIP_COMMIT } }),
    );
    expect(verified.observed_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(verified.observed_commit).toBe(TIP_COMMIT);

    const unverified = runOnlineFit("!HTTP 403: forbidden");
    expect(unverified.observed_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(unverified.observed_commit).toBeUndefined();
  });
});
