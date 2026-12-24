/**
 * drive-pr: GitHub's closing references are compared with the item a pull
 * request delivers (and a batch's items) before mark-ready marks it Ready.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  extraClosingReferences,
  type ClosingRules,
  type PullClosingState,
} from "../../../packages/harness/src/skills/drive-pr/lib/closing-references.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  SCRIPTS,
  scratchClean,
  useDrivePrSuite,
  writeFixture as rawFixture,
} from "./drive-pr-harness.ts";
import { markReady } from "./mark-ready-harness.ts";
import { scriptArgv } from "../../../lib/test-helpers/script-argv.ts";

async function readyMarked(stateDir: string): Promise<string> {
  const env = { ...process.env, DRIVE_PR_STATE_DIR: stateDir };
  const argv = scriptArgv(
    join(SCRIPTS, "drive-state.ts"),
    "ready-marked",
    "999",
  );
  const proc = Bun.spawn(argv, { cwd: scratchClean.dir, env, stdout: "pipe" });
  const [stdout] = await Promise.all([
    new Response(proc.stdout).text(),
    proc.exited,
  ]);
  return stdout.trim();
}

useDrivePrSuite();
const writeFixture = (f: Parameters<typeof rawFixture>[0]) =>
  rawFixture(f, scratchClean.dir);

const REPO = "example-org/example-repo";
const rules: ClosingRules = {
  repository: REPO,
  issueRepository: REPO,
  branchPattern: "{key_lower}-{slug}",
};

function state(
  body: string,
  headRefName: string,
  closing: Array<{ number: number; repository?: string }>,
): PullClosingState {
  return {
    body,
    headRefName,
    repository: REPO,
    closing: closing.map((ref) => ({
      repository: ref.repository ?? REPO,
      number: ref.number,
    })),
  };
}

describe("closing references", () => {
  it("flags an unrelated issue a prose closing keyword would close (#838's case)", () => {
    const pull = state(
      [
        "Closes #838",
        "",
        "## Out-of-tree follow-ups",
        "",
        "- [ ] A person fills in the verification record and then closes #709.",
        "",
      ].join("\n"),
      "838-out-of-tree-followups",
      [{ number: 838 }, { number: 709 }],
    );
    const extras = extraClosingReferences(pull, rules);
    expect(extras.map((extra) => extra.label)).toEqual(["#709"]);
  });

  it("accepts every item of a work-batch inventory and flags anything else", () => {
    const pull = state(
      [
        "## Batch",
        "",
        "| Issue | Commits | What changed |",
        "|-------|---------|--------------|",
        "| Closes #12 | `a1b2c3d` | Rounded the total |",
        "| Closes #13 | `d4e5f6a` | Named the currency |",
        "",
        "## Out-of-tree follow-ups",
        "",
        "- [ ] Then closes #70.",
        "",
      ].join("\n"),
      "12-batch",
      [{ number: 12 }, { number: 13 }, { number: 70 }],
    );
    expect(
      extraClosingReferences(pull, rules).map((extra) => extra.label),
    ).toEqual(["#70"]);
  });

  it("keeps local trailers and batch items in the PR repository when the tracker is elsewhere", () => {
    const tracker = "example-org/tracker";
    const pull = state(
      [
        "Closes #12 and example-org/tracker#16",
        "",
        "| Issue | Commits | What changed |",
        "|-------|---------|--------------|",
        "| Closes #13 | abc | One |",
        "| Closes example-org/tracker#14 | def | Two |",
      ].join("\n"),
      "15-fix",
      [
        { number: 12 },
        { number: 13 },
        { repository: tracker, number: 14 },
        { repository: tracker, number: 15 },
        { repository: tracker, number: 16 },
        { number: 15 },
        { repository: tracker, number: 12 },
        { repository: tracker, number: 13 },
      ],
    );
    expect(
      extraClosingReferences(pull, { ...rules, issueRepository: tracker }).map(
        (extra) => extra.label,
      ),
    ).toEqual(["#15", `${tracker}#12`, `${tracker}#13`]);
  });

  it("names a qualified issue in another repository", () => {
    const pull = state("Closes #12\n\nThen closes owner/other#70.", "12-fix", [
      { number: 12 },
      { repository: "owner/other", number: 70 },
    ]);
    expect(
      extraClosingReferences(pull, rules).map((extra) => extra.label),
    ).toEqual(["owner/other#70"]);
  });
});

describe("mark-ready closing references", () => {
  it("accepts GitHub issue branches, trailers and batch items with an external tracker", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [],
      isDraft: true,
      headRefName: "jig/issue-14-1",
      body: [
        "Closes #12",
        "",
        "| Issue | Commits | What changed |",
        "|-------|---------|--------------|",
        "| Closes #13 | abc | One |",
      ].join("\n"),
      closingIssuesReferences: [{ number: 12 }, { number: 13 }, { number: 14 }],
    });
    const overlay = join(dir, "jig.yaml");
    writeFileSync(overlay, "issue_tracker:\n  adapter: linear\n  team: ENG\n");
    const result = await markReady(dir, stateDir, [], { JIG_OVERLAY: overlay });
    expectSpawnExit({ ...result, stdout: result.outcome }, 0);
    expect(result.outcome).toBe("marked");
  });

  it("reports extra issues from the description and from other forge links", async () => {
    const body = "Closes #999\n\n- Then closes #709.\n";
    const { dir, stateDir } = writeFixture({
      threads: [],
      isDraft: true,
      headRefName: "999-probe",
      body,
      closingIssuesReferences: [
        { number: 999 },
        { number: 709 },
        { number: 710 },
      ],
    });
    const result = await markReady(dir, stateDir);
    expectSpawnExit({ ...result, stdout: result.outcome }, 1);
    expect(result.stderr).toContain("#709, #710");
    const view = JSON.parse(
      readFileSync(join(dir, "pr-view.json"), "utf8"),
    ) as { body: string };
    expect(view.body).toBe(body);
    expect(existsSync(join(dir, "ready-calls"))).toBe(false);
  });

  it("records an already-Ready pull request before its closing references are judged", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [],
      headRefName: "999-probe",
      body: "Closes #999\n",
      closingIssuesReferences: [{ number: 999 }, { number: 709 }],
    });
    const result = await markReady(dir, stateDir, ["--record-only"]);
    expectSpawnExit({ ...result, stdout: result.outcome }, 1);
    expect(result.stderr).toContain("#709");
    expect(await readyMarked(stateDir)).not.toBe("0");

    const retry = await markReady(dir, stateDir);
    expectSpawnExit({ ...retry, stdout: retry.outcome }, 1);
    expect(retry.stderr).toContain("#709");
    expect(existsSync(join(dir, "ready-calls"))).toBe(false);

    const viewPath = join(dir, "pr-view.json");
    const view = JSON.parse(readFileSync(viewPath, "utf8"));
    view.closingIssuesReferences = view.closingIssuesReferences.filter(
      (issue: { number: number }) => issue.number === 999,
    );
    writeFileSync(viewPath, JSON.stringify(view));
    const repaired = await markReady(dir, stateDir);
    expectSpawnExit({ ...repaired, stdout: repaired.outcome }, 0);
    expect(repaired.outcome).toBe("already-marked");
    expect(existsSync(join(dir, "ready-calls"))).toBe(false);
  });

  it("leaves visible prose, examples and comments intact while an extra forge link blocks Ready", async () => {
    const body = [
      "Closes #999",
      "",
      "Then closes #709.",
      "",
      "```md",
      "Then closes #709.",
      "```",
      "",
      "`Then closes #709.`",
      "<!-- Then closes #709. -->",
    ].join("\n");
    const { dir, stateDir } = writeFixture({
      threads: [],
      isDraft: true,
      headRefName: "999-probe",
      body,
      closingIssuesReferences: [{ number: 999 }, { number: 709 }],
    });
    const result = await markReady(dir, stateDir);
    expectSpawnExit({ ...result, stdout: result.outcome }, 1);
    expect(result.stderr).toContain("#709");
    const view = JSON.parse(
      readFileSync(join(dir, "pr-view.json"), "utf8"),
    ) as { body: string };
    expect(view.body).toBe(body);
    expect(existsSync(join(dir, "ready-calls"))).toBe(false);
  });

  it("refuses to mark Ready when extra links are absent from the description", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [],
      isDraft: true,
      headRefName: "999-probe",
      body: "Closes #999\n",
      closingIssuesReferences: [
        { number: 999 },
        { number: 709 },
        { number: 710 },
      ],
    });
    const result = await markReady(dir, stateDir);
    expectSpawnExit({ ...result, stdout: result.outcome }, 1);
    expect(result.outcome).toBe("");
    expect(result.stderr).toContain("#709, #710");
    expect(result.stderr).toContain("Refusing to mark PR #999 Ready");
    expect(existsSync(join(dir, "ready-calls"))).toBe(false);
  });

  it("allows the items of a batch", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [],
      isDraft: true,
      headRefName: "999-batch",
      body: [
        "## Batch",
        "",
        "| Issue | Commits | What changed |",
        "|-------|---------|--------------|",
        "| Closes #999 | `a1b2c3d` | One |",
        "| Closes #1000 | `d4e5f6a` | Two |",
        "",
      ].join("\n"),
      closingIssuesReferences: [{ number: 999 }, { number: 1000 }],
    });
    const result = await markReady(dir, stateDir);
    expectSpawnExit({ ...result, stdout: result.outcome }, 0);
    expect(result.outcome).toBe("marked");
  });

  it("refuses on an incomplete closing-references page rather than judging a partial list", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [],
      isDraft: true,
      headRefName: "999-probe",
      body: "Closes #999\n",
      closingReferencesIncomplete: true,
    });
    const result = await markReady(dir, stateDir);
    expectSpawnExit({ ...result, stdout: result.outcome }, 1);
    expect(result.stderr).toContain("more closing references");
    expect(existsSync(join(dir, "ready-calls"))).toBe(false);
  });
});
