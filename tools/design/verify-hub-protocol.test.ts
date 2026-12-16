import { describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { verifyHubProtocolDesign } from "./verify-hub-protocol.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..");

function copyProtocolTree(): string {
  const tempRoot = mkdtempSync(join(tmpdir(), "jig-hub-proto-"));
  cpSync(
    join(REPO_ROOT, "design", "hub-protocol"),
    join(tempRoot, "design", "hub-protocol"),
    { recursive: true },
  );
  return tempRoot;
}

describe("verifyHubProtocolDesign", () => {
  test("verifies all committed schemas, accepted/rejected fixtures and operation IDs", () => {
    const summary = verifyHubProtocolDesign(REPO_ROOT);
    expect(summary.failures).toEqual([]);
    expect(summary.schemaCount).toBe(7);
    expect(summary.acceptedCount).toBe(30);
    expect(summary.rejectedCount).toBe(20);
    expect(summary.operationCount).toBe(82);
  });

  test("fails when a rejected fixture is mutated to pass or an operation ID is dropped", () => {
    const tempRoot = copyProtocolTree();
    try {
      // Mutate a hostile fixture so it becomes valid — verifier MUST fail.
      writeFileSync(
        join(
          tempRoot,
          "design",
          "hub-protocol",
          "fixtures",
          "rejected",
          "snake-case-work-id-alone.json",
        ),
        JSON.stringify({
          kind: "work.retry",
          v: 1,
          id: "now-valid",
          payload: {
            workId: "w7",
            expectedEvidenceRevision: 42,
            idempotencyKey: "retry-w7-r42",
          },
        }),
      );
      // Drop verification-matrix.md coverage — verifier MUST report missing OP IDs.
      writeFileSync(
        join(tempRoot, "design", "hub-protocol", "verification-matrix.md"),
        "# Empty matrix\n",
      );
      const summary = verifyHubProtocolDesign(tempRoot);
      expect(
        summary.failures.some((line) =>
          line.includes("snake-case-work-id-alone.json unexpectedly PASSED"),
        ),
      ).toBe(true);
      expect(
        summary.failures.some((line) =>
          line.includes("missing from verification-matrix.md"),
        ),
      ).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
