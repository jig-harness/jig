// Scope: candidate client check results bound to the exact artifact, and the
// adoption decision the updater takes from them: a missing result, one for
// another digest, target or contract revision, and a failure keep the client
// in use; only a passing applicable result adopts.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adoptionDecision,
  appendCheckResult,
  type CandidateArtifact,
  CLIENT_CHECK_RESULT_SCHEMA,
  CLIENT_CONTRACT_REVISION,
  type ClientCheckResult,
  readCheckResults,
} from "../../../packages/harness/src/clients/results.ts";
import { checkResultsPath } from "../../../packages/harness/src/clients/types.ts";

const DIGEST_A = `sha256:${"a".repeat(64)}`;
const DIGEST_B = `sha256:${"b".repeat(64)}`;

const artifact: CandidateArtifact = {
  tool: "codex",
  version: "0.181.0",
  programDigest: DIGEST_A,
  target: "linux-x64",
  contractRevision: CLIENT_CONTRACT_REVISION,
};

const result = (
  over: Partial<Omit<ClientCheckResult, "schema">> = {},
): ClientCheckResult => ({
  schema: CLIENT_CHECK_RESULT_SCHEMA,
  tool: "codex",
  version: "0.181.0",
  programDigest: DIGEST_A,
  target: "linux-x64",
  contractRevision: CLIENT_CONTRACT_REVISION,
  source: "github-release",
  checkedAtMs: 1_000,
  outcome: "pass",
  ...over,
});

describe("client check results and adoption", () => {
  let scratch: string;

  beforeAll(() => {
    scratch = realpathSync.native(
      mkdtempSync(join(tmpdir(), "jig-clients-results-")),
    );
  });

  afterAll(() => {
    rmSync(scratch, { recursive: true, force: true });
  });

  const freshHome = (name: string): string => {
    const home = join(scratch, name);
    mkdirSync(home, { recursive: true });
    return home;
  };

  test("a missing result keeps the client in use", () => {
    const decision = adoptionDecision([], artifact);
    expect(decision.adopt).toBe(false);
    if (!decision.adopt)
      expect(decision.reason).toBe("no check result for codex 0.181.0");
  });

  test("a passing result for a different digest does not apply", () => {
    const decision = adoptionDecision(
      [result({ programDigest: DIGEST_B })],
      artifact,
    );
    expect(decision.adopt).toBe(false);
    if (!decision.adopt)
      expect(decision.reason).toContain(`digest ${DIGEST_B}`);
  });

  test("a passing result for another target or contract revision does not apply", () => {
    const otherTarget = adoptionDecision(
      [result({ target: "darwin-arm64" })],
      artifact,
    );
    expect(otherTarget.adopt).toBe(false);
    if (!otherTarget.adopt)
      expect(otherTarget.reason).toContain("target darwin-arm64");
    const olderContract = adoptionDecision(
      [result({ contractRevision: CLIENT_CONTRACT_REVISION + 1 })],
      artifact,
    );
    expect(olderContract.adopt).toBe(false);
    if (!olderContract.adopt)
      expect(olderContract.reason).toContain("contract revision");
  });

  test("a failing candidate keeps the client in use and names the failed check", () => {
    const decision = adoptionDecision(
      [
        result({ checkedAtMs: 1_000 }),
        result({
          checkedAtMs: 2_000,
          outcome: "fail",
          failedCheck: "smoke",
          reason: "malformed event",
        }),
      ],
      artifact,
    );
    expect(decision.adopt).toBe(false);
    if (!decision.adopt)
      expect(decision.reason).toBe(
        "codex 0.181.0 failed its smoke check: malformed event",
      );
  });

  test("the newest applicable passing result adopts", () => {
    const decision = adoptionDecision(
      [
        result({ checkedAtMs: 1_000, outcome: "fail", failedCheck: "smoke" }),
        result({ checkedAtMs: 2_000 }),
        result({
          checkedAtMs: 3_000,
          programDigest: DIGEST_B,
          outcome: "fail",
        }),
      ],
      artifact,
    );
    expect(decision.adopt).toBe(true);
    if (decision.adopt) expect(decision.result.checkedAtMs).toBe(2_000);
  });

  test("the newest result is the last one recorded, whatever the clock said", () => {
    const decision = adoptionDecision(
      [
        result({ checkedAtMs: 5_000, outcome: "fail", failedCheck: "smoke" }),
        result({ checkedAtMs: 1_000 }),
      ],
      artifact,
    );
    expect(decision.adopt).toBe(true);
  });

  test("a pass that carries a failure, or a failure without its check, is not a result", () => {
    const home = freshHome("inconsistent");
    mkdirSync(join(home, "harness", "clients"), { recursive: true });
    appendFileSync(
      checkResultsPath(home),
      `${JSON.stringify(result({ failedCheck: "smoke", reason: "x" }))}\n${JSON.stringify(result({ outcome: "fail" }))}\n`,
    );
    expect(readCheckResults(home)).toHaveLength(0);
    const written = appendCheckResult(home, result({ outcome: "fail" }));
    expect(written.ok).toBe(false);
  });

  test("a torn last line does not swallow the next result", () => {
    const home = freshHome("torn");
    mkdirSync(join(home, "harness", "clients"), { recursive: true });
    appendFileSync(checkResultsPath(home), '{"schema":"jig-client-check-res');
    const written = appendCheckResult(home, result());
    expect(written.ok).toBe(true);
    expect(readCheckResults(home)).toHaveLength(1);
  });

  test("only the log's tail is read", () => {
    const home = freshHome("tail");
    mkdirSync(join(home, "harness", "clients"), { recursive: true });
    const filler = `${"x".repeat(700 * 1024)}\n`;
    appendFileSync(
      checkResultsPath(home),
      `${JSON.stringify(result())}\n${filler}${filler}`,
    );
    expect(readCheckResults(home)).toHaveLength(0);
  });

  test("results round-trip through the log and an unreadable line never counts", () => {
    const home = freshHome("round-trip");
    const written = appendCheckResult(home, result());
    expect(written.ok).toBe(true);
    appendFileSync(
      checkResultsPath(home),
      `${JSON.stringify({ ...result({ programDigest: DIGEST_B }), extra: 1 })}\nnot json\n`,
    );
    const read = readCheckResults(home);
    expect(read).toHaveLength(1);
    expect(read[0]?.programDigest).toBe(DIGEST_A);
    expect(
      adoptionDecision(read, { ...artifact, programDigest: DIGEST_B }).adopt,
    ).toBe(false);
  });

  test("a result that cannot be written is answered", () => {
    const home = freshHome("unwritable");
    mkdirSync(checkResultsPath(home), { recursive: true });
    const written = appendCheckResult(home, result());
    expect(written.ok).toBe(false);
    if (!written.ok) expect(written.code).toBe("dependency-unavailable");
  });
});
