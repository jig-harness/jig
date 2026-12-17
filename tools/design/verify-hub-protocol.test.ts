import { describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

function injectProtocolViolations(tempRoot: string): void {
  const protoDir = join(tempRoot, "design", "hub-protocol");
  writeFileSync(
    join(protoDir, "fixtures", "rejected", "snake-case-work-id-alone.json"),
    JSON.stringify({
      kind: "work.retry",
      v: 1,
      id: "now-valid",
      payload: {
        workId: "w7",
        expectedEvidenceRevision: 81,
        idempotencyKey: "retry-w7-r81",
      },
    }),
  );
  writeFileSync(
    join(protoDir, "traces.md"),
    '# Broken trace\n\n```json\n{"kind":"epoch.fetch"}\n```\n',
  );
  writeFileSync(
    join(protoDir, "README.md"),
    "# Scar test\n\nUnder D2 we do this. See [missing](#does-not-exist).\n",
  );
  writeFileSync(join(protoDir, "verification-matrix.md"), "# Empty matrix\n");
  writeFileSync(
    join(protoDir, "schemas", "registry.json"),
    JSON.stringify({ version: 1, operations: [] }),
  );
}

describe("verifyHubProtocolDesign", () => {
  test("verifies all committed schemas, registry entries, accepted/rejected fixtures, trace blocks and operation IDs", () => {
    const summary = verifyHubProtocolDesign(REPO_ROOT);
    expect(summary.failures).toEqual([]);
    expect(summary.schemaCount).toBe(7);
    expect(summary.definitionCount).toBeGreaterThanOrEqual(100);
    expect(summary.registryCount).toBe(96);
    expect(summary.acceptedCount).toBe(94);
    expect(summary.rejectedCount).toBe(61);
    expect(summary.traceBlockCount).toBeGreaterThanOrEqual(54);
    expect(summary.operationCount).toBe(96);
  });

  test("fails when a rejected fixture passes, a trace block is invalid, a scar appears, registry drifts, or an operation is dropped", () => {
    const tempRoot = copyProtocolTree();
    try {
      injectProtocolViolations(tempRoot);
      const summary = verifyHubProtocolDesign(tempRoot);
      const hasFailure = (needle: string) =>
        summary.failures.some((line) => line.includes(needle));
      expect(
        hasFailure("snake-case-work-id-alone.json unexpectedly PASSED"),
      ).toBe(true);
      expect(hasFailure("traces.md block #1: missing preceding")).toBe(true);
      expect(hasFailure("shorthand decision-scar label")).toBe(true);
      expect(hasFailure("broken anchor")).toBe(true);
      expect(hasFailure("missing from verification-matrix.md")).toBe(true);
      expect(hasFailure("missing from schemas/registry.json")).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("fails when a cutover auth or MCP route binding is dropped from registry.json", () => {
    const tempRoot = copyProtocolTree();
    try {
      const regPath = join(
        tempRoot,
        "design",
        "hub-protocol",
        "schemas",
        "registry.json",
      );
      const reg = JSON.parse(readFileSync(regPath, "utf8")) as {
        operations: Array<Record<string, unknown>>;
      };
      for (const op of reg.operations) {
        if (op.opId === "OP-VIEW-15") {
          op.bindings = [
            {
              route: "POST /feed/fleet/hosts",
              audience: "feed",
              direction: "client-to-hub",
              version: 1,
            },
          ];
        }
      }
      writeFileSync(regPath, JSON.stringify(reg, null, 2));
      const summary = verifyHubProtocolDesign(tempRoot);
      expect(
        summary.failures.some((line) =>
          line.includes("OP-VIEW-15: catalog declares feed/auth transport"),
        ),
      ).toBe(true);
      expect(
        summary.failures.some((line) =>
          line.includes(
            'OP-VIEW-15: catalog declares MCP tool "hub_host_capacity"',
          ),
        ),
      ).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
