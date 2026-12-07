/**
 * Every autonomous decision is recorded: `drive-state.ts record-decision`
 * appends one with the level it was taken under, and the handoff lists it
 * under `## Decisions taken unattended`, counting one with no record as a
 * defect.
 */
import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectSpawnExit } from "../../../../lib/test-helpers/expect-spawn-exit.ts";
import { commitPolicyBase } from "../../../../lib/test-helpers/policy-base.ts";
import { isRecordUrl } from "../scripts/lib/state/decisions.ts";
import { redact } from "../scripts/lib/state/ledger.ts";
import { useDrivePrSuite } from "./drive-pr-harness.ts";
import { createStateDurabilityFixtures } from "./drive-pr-state-durability-fixtures.ts";

useDrivePrSuite();

const { stateDirFor, state } = createStateDurabilityFixtures();

/**
 * A driver pass's configuration at `unattended`: the level from an overlay,
 * and the base-branch policy that allows it, in a scratch clone the pass
 * reads as its repository.
 */
function unattendedOverlay(): Record<string, string> {
  const dir = mkdtempSync(join(tmpdir(), "decisions-overlay-"));
  const path = join(dir, "jig.yaml");
  writeFileSync(path, "autonomy:\n  level: unattended\n");
  return {
    JIG_OVERLAY: path,
    JIG_CONSUMER_ROOT: dir,
    ...commitPolicyBase(dir, "autonomy:\n  max_level: unattended\n"),
  };
}

describe("record-decision", () => {
  it("refuses a decision when the drive's base policy is unreadable", async () => {
    const d = stateDirFor("unreadable-policy");
    const result = await state(
      d,
      ["record-decision", "999"],
      { DRIVE_PR_TARGET: "999", DRIVE_PR_POLICY_BASE: "" },
      JSON.stringify({
        class: "file-issue",
        what: "filed a follow-up",
        reverse: "close the issue",
        level: "wide",
      }),
    );
    expectSpawnExit(result, 3);
    expect(result.stderr).toContain("POLICY_UNREADABLE");
    expect(result.stderr).toContain("human-decision");
    const stateAfterRefusal = await state(d, ["get", "999"]);
    expect(JSON.parse(stateAfterRefusal.stdout).decisions ?? []).toEqual([]);
  });

  it("does not trust a caller's posted assertion when policy is unreadable", async () => {
    const d = stateDirFor("unreadable-policy-posted");
    const result = await state(
      d,
      ["record-decision", "999"],
      { DRIVE_PR_TARGET: "999", DRIVE_PR_POLICY_BASE: "" },
      JSON.stringify({
        class: "provisional-reply",
        what: "kept the retry budget",
        record: "https://example.invalid/pull/999#comment-1",
        reverse: "comment on the thread",
        key: "PRRT_example",
        outcome: "wont-fix",
        posted: true,
      }),
    );
    expectSpawnExit(result, 3);
    const stateAfterRefusal = await state(d, ["get", "999"]);
    expect(JSON.parse(stateAfterRefusal.stdout).decisions ?? []).toEqual([]);
  });

  it("refuses an unverified recovered provisional decision when policy is unreadable", async () => {
    const d = stateDirFor("unreadable-policy-recovery");
    const result = await state(
      d,
      ["record-decision", "999"],
      { DRIVE_PR_TARGET: "999", DRIVE_PR_POLICY_BASE: "" },
      JSON.stringify({
        class: "decide-provisional",
        what: "kept the parser module",
        record: "https://example.invalid/pull/999#comment-1",
        reverse: "answer parser-split: on the pull request",
        key: "parser-split",
        recovered: true,
      }),
    );
    expectSpawnExit(result, 3);
    expect(result.stderr).toContain(
      "only for an existing provisional thread reply",
    );
    const stateAfterRecovery = await state(d, ["get", "999"]);
    expect(JSON.parse(stateAfterRecovery.stdout).decisions ?? []).toEqual([]);
  });

  it("records the level, class, record and how to reverse it", async () => {
    const d = stateDirFor("decision-recorded");
    const env = {
      DRIVE_PR_HANDOFF_DIR: join(d, "handoff"),
      DRIVE_PR_TARGET: "999",
      ...unattendedOverlay(),
    };
    const r = await state(
      d,
      ["record-decision", "999"],
      env,
      JSON.stringify({
        class: "file-issue",
        what: "filed the follow-up for the unvalidated retry budget",
        record: "https://example.invalid/issues/7",
        reverse: "close the issue",
      }),
    );
    expectSpawnExit(r, 0);
    await state(d, ["handoff", "999"], env);
    const handoff = readFileSync(join(d, "handoff", "pr-drive-999.md"), "utf8");
    expect(handoff).toContain("## Decisions taken unattended");
    expect(handoff).toContain(
      "- **file-issue** at `unattended`, round 0: filed the follow-up",
    );
    expect(handoff).toContain("to reverse: close the issue");
    expect(handoff).not.toContain("a defect");
  });

  it("records the level the caller captured, not the one in force now", async () => {
    const d = stateDirFor("decision-captured-level");
    const env = {
      DRIVE_PR_HANDOFF_DIR: join(d, "handoff"),
      DRIVE_PR_TARGET: "999",
      ...unattendedOverlay(),
    };
    const r = await state(
      d,
      ["record-decision", "999"],
      env,
      JSON.stringify({
        class: "file-issue",
        what: "filed the follow-up for the unvalidated retry budget",
        record: "https://example.invalid/issues/7",
        reverse: "close the issue",
        level: "wide",
      }),
    );
    expectSpawnExit(r, 0);
    await state(d, ["handoff", "999"], env);
    const handoff = readFileSync(join(d, "handoff", "pr-drive-999.md"), "utf8");
    expect(handoff).toContain("- **file-issue** at `wide`, round 0");
    expect(handoff).not.toContain("at `unattended`");
  });

  it("refuses a captured level that is not an autonomy level", async () => {
    const d = stateDirFor("decision-bad-level");
    const r = await state(
      d,
      ["record-decision", "999"],
      { DRIVE_PR_TARGET: "999", ...unattendedOverlay() },
      JSON.stringify({
        class: "file-issue",
        what: "filed it",
        reverse: "close the issue",
        level: "reckless",
      }),
    );
    expectSpawnExit(r, 2);
  });

  it("counts a decision with no record as a defect", async () => {
    const d = stateDirFor("decision-unrecorded");
    const env = { DRIVE_PR_HANDOFF_DIR: join(d, "handoff") };
    const r = await state(
      d,
      ["record-decision", "999"],
      env,
      JSON.stringify({
        class: "decide-reversible",
        what: "kept the parser in one module",
        reverse: "split it in a later pull request",
      }),
    );
    expectSpawnExit(r, 0);
    expect(r.stderr).toContain("counts it as a defect");
    const handoff = readFileSync(join(d, "handoff", "pr-drive-999.md"), "utf8");
    expect(handoff).toContain("at `attended`");
    expect(handoff).toContain("1 decision(s) without a record");
  });

  it("refuses a class outside the decision classes", async () => {
    const d = stateDirFor("decision-bad-class");
    const r = await state(
      d,
      ["record-decision", "999"],
      {},
      JSON.stringify({ class: "merge", what: "x", reverse: "y" }),
    );
    expectSpawnExit(r, 2);
    expect(r.stderr).toContain("class must be one of");
  });

  it("refuses a record that is a placeholder rather than a url", async () => {
    const records = ["none", "TODO", "#", "ftp://example.invalid/x"];
    for (const [i, record] of records.entries()) {
      const d = stateDirFor(`decision-bad-record-${i}`);
      const r = await state(
        d,
        ["record-decision", "999"],
        {},
        JSON.stringify({
          class: "file-issue",
          what: "filed the follow-up",
          record,
          reverse: "close the issue",
        }),
      );
      expectSpawnExit(r, 2);
      expect(r.stderr).toContain("record an http(s) url");
    }
  });
});

describe("a record url in the ledger", () => {
  it("refuses user information, which redaction would turn into an unreadable url", () => {
    for (const url of [
      "https://first.last@example.co.uk/issues/7",
      "https://user:secret@example.invalid/issues/7",
      "https://user@example.invalid/issues/7",
    ])
      expect(isRecordUrl(url)).toBe(false);
  });

  it("stays a record url once redacted", () => {
    for (const url of [
      "https://example.invalid/issues/7",
      "https://example.invalid/people/first.last@example.co.uk/issues/7",
      "https://example.invalid/issues?by=first.last@example.co.uk",
      "https://example.invalid/runs/acct-0123456789abcdef",
    ]) {
      expect(isRecordUrl(url)).toBe(true);
      expect(isRecordUrl(redact(url))).toBe(true);
    }
  });
});
