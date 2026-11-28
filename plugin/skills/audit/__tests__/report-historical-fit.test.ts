/**
 * Historical audit reports keep live repository-host facts separate from the
 * audited commit in both the HTML sheet and Markdown copy, while current-tip
 * audits (including `--at HEAD` on the tip) keep the standard Facts section.
 */
import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { configFit } from "../scripts/config-fit.ts";
import { renderReportHtml } from "../scripts/report/html.ts";
import { renderReportMarkdown } from "../scripts/report/markdown.ts";
import { parseFit } from "../scripts/report/source.ts";
import { commitFiles, git, scratchRepo } from "./helpers.ts";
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

describe("historical live fit facts", () => {
  test("labels live host facts separately in HTML and Markdown when observed_commit differs from record.commit", () => {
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
      },
      "historical.fit.json",
    );

    const expectedNote = `Observed from the live repository host on 2026-11-28 at aaaaaaa, not at the audited commit ${SHORT_AUDITED}: these reflect current host settings, not historical enforcement.`;
    const md = renderReportMarkdown(historical);
    expect(md).toContain(
      "### Facts\n\n- contributors: 4 people in the last 90 days",
    );
    expect(md).toContain("### Live host facts (current, not historical)");
    expect(md).toContain(expectedNote);
    expect(md).toContain("- branch\\_protection: requires gates");

    const html = renderReportHtml(historical);
    expect(html).toContain(
      '<h3 class="sev-h">Facts</h3><dl class="kv"><dt>contributors</dt>',
    );
    expect(html).toContain(
      '<h3 class="sev-h">Live host facts (current, not historical)</h3>',
    );
    expect(html).toContain(expectedNote);
    expect(html).toContain("<dt>required_checks</dt><dd>gates</dd>");
  });

  test("keeps facts under the standard Facts heading when observed_commit matches record.commit on the same date", () => {
    const base = reportInput();
    const currentTip = inputWithFit(
      {
        observed_at: base.record.date,
        observed_commit: base.record.commit,
        facts: {
          integration_branch: "main",
          branch_protection: "requires gates",
        },
      },
      "current-tip.fit.json",
    );

    expect(renderReportMarkdown(currentTip)).not.toContain("Live host facts");
    expect(renderReportHtml(currentTip)).not.toContain("Live host facts");
    expect(renderReportMarkdown(currentTip)).toContain(
      "### Facts\n\n- integration\\_branch: main\n- branch\\_protection: requires gates",
    );
  });

  test("triggers historical labeling when observed_at is later than record.date or behind_integration_branch is non-zero", () => {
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

  test("configFit records observed_at and observed_commit from the integration tip", async () => {
    const root = scratchRepo({ "README.md": "v1\n" });
    try {
      const tip = commitFiles(root, { "README.md": "v2\n" }, "tip");
      git(root, "update-ref", "refs/remotes/origin/main", tip);
      git(
        root,
        "symbolic-ref",
        "refs/remotes/origin/HEAD",
        "refs/remotes/origin/main",
      );
      const report = await configFit({
        root,
        file: `${root}/.config/jig.yaml`,
        offline: true,
        recordPath: `${root}/.config/jig-audit.yaml`,
      });
      expect(report.observed_at).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(report.observed_commit).toBe(tip);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
