/**
 * drive-pr: GitHub's closing references are compared with the item a pull
 * request delivers (and a batch's items) before mark-ready marks it Ready.
 */
import { describe, expect, it } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  closingReferencesInText,
  extraClosingReferences,
  pullBodyWriteArgs,
  rewriteExtraClosingKeywords,
  type ClosingRules,
  type PullClosingState,
} from "../../../packages/harness/src/skills/drive-pr/lib/closing-references.ts";
import { numberKeys } from "../../../plugin/shared/tracker/keys.ts";
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import {
  SCRIPTS,
  scratchClean,
  useDrivePrSuite,
  writeFixture as rawFixture,
} from "./drive-pr-harness.ts";
import { markReady } from "./mark-ready-harness.ts";
import { commandPublication } from "../../../plugin/shared/outbound/publication.ts";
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
  keys: numberKeys(REPO),
  branchPattern: "{key_lower}-{slug}",
};

function state(
  body: string,
  headRefName: string,
  closing: Array<{ number: number; repository?: string }>,
): PullClosingState {
  return {
    id: "PR_999",
    body,
    updatedAt: "2026-09-10T10:00:00Z",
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

    const rewritten = rewriteExtraClosingKeywords(
      pull.body,
      extras,
      pull.repository,
    );
    expect(rewritten).toContain("Closes #838");
    expect(rewritten).toContain("then references #709");
    expect(rewritten).not.toMatch(/\bcloses #709\b/i);
    expect(
      closingReferencesInText(rewritten, pull.repository).map(
        (ref) => ref.number,
      ),
    ).toEqual([838]);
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

  it("does not match prose with the reference before the verb", () => {
    expect(
      closingReferencesInText(
        "#123 can then be closed; close it afterwards.",
        REPO,
      ),
    ).toEqual([]);
  });

  it("keeps an own item closed when its closing list also names an extra issue", () => {
    const rewritten = rewriteExtraClosingKeywords(
      "Closes #12 and #70, then Closes #13.",
      [
        { repository: REPO, number: 70 },
        { repository: REPO, number: 13 },
      ],
      REPO,
    );
    expect(rewritten).toBe("Closes #12, references #70, then References #13.");
  });

  it("names a qualified issue in another repository", () => {
    const pull = state("Closes #12 and owner/other#70", "12-fix", [
      { number: 12 },
      { repository: "owner/other", number: 70 },
    ]);
    expect(
      extraClosingReferences(pull, rules).map((extra) => extra.label),
    ).toEqual(["owner/other#70"]);
  });
});

describe("mark-ready closing references", () => {
  it("sends a description write the publication guard can prove: the mutation's own variables, its pull request node", () => {
    const act = commandPublication(
      ["gh", ...pullBodyWriteArgs("PR_kwDO1", "Refs #709")],
      {},
    );
    expect(act?.unreadable).toBeUndefined();
    expect(act?.nodes).toEqual(["PR_kwDO1"]);
  });

  it("refuses, naming it, an extra issue its description does not name after a closing keyword", async () => {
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
    expect(result.stderr).toContain(
      "#710 is not named after a closing keyword",
    );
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
  });

  it("reports every extra issue and rewrites the description before marking Ready", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [],
      isDraft: true,
      headRefName: "999-probe",
      body: "Closes #999\n\n## Out-of-tree follow-ups\n\n- [ ] Then closes #709.\n",
      closingIssuesReferences: [{ number: 999 }, { number: 709 }],
    });
    const result = await markReady(dir, stateDir);
    expectSpawnExit({ ...result, stdout: result.outcome }, 0);
    expect(result.outcome).toBe("marked");
    expect(result.stderr).toContain("#709");
    expect(result.stderr).toContain("rewrote");
    const view = JSON.parse(
      readFileSync(join(dir, "pr-view.json"), "utf8"),
    ) as { body: string };
    expect(view.body).toContain("Closes #999");
    expect(view.body).toContain("references #709");
    expect(view.body).not.toMatch(/\bcloses #709\b/i);
    expect(readFileSync(join(dir, "ready-calls"), "utf8").trim()).toBe("999");
  });

  it("refuses to mark Ready, naming each extra issue, when the description cannot be rewritten", async () => {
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

  it("allows the items of a batch and rewrites only an extra issue", async () => {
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
        "## Out-of-tree follow-ups",
        "",
        "- [ ] Then closes #709.",
        "",
      ].join("\n"),
      closingIssuesReferences: [
        { number: 999 },
        { number: 1000 },
        { number: 709 },
      ],
    });
    const result = await markReady(dir, stateDir);
    expectSpawnExit({ ...result, stdout: result.outcome }, 0);
    expect(result.outcome).toBe("marked");
    expect(result.stderr).toContain("#709");
    expect(result.stderr).not.toContain("would close #999");
    const view = JSON.parse(
      readFileSync(join(dir, "pr-view.json"), "utf8"),
    ) as { body: string };
    expect(view.body).toContain("Closes #999");
    expect(view.body).toContain("Closes #1000");
    expect(view.body).toContain("references #709");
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

  it("refuses when the description moves while its closing references are checked", async () => {
    const { dir, stateDir } = writeFixture({
      threads: [],
      isDraft: true,
      headRefName: "999-probe",
      body: "Closes #999\n\n- Then closes #709.\n",
      closingIssuesReferences: [{ number: 999 }, { number: 709 }],
      closingReferenceMovesOnce: true,
    });
    const result = await markReady(dir, stateDir);
    expectSpawnExit({ ...result, stdout: result.outcome }, 1);
    expect(result.stderr).toContain(
      "edited while its closing references were checked",
    );
    expect(existsSync(join(dir, "ready-calls"))).toBe(false);
  });
});
