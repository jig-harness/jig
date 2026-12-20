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
import actionEvidence from "../../design/hub-protocol/fixtures/accepted/viewer-action-evidence.json";
import { checkSharedRuntimeSemantics } from "./hub-protocol-semantics.ts";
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

function mutateRegistry(
  tempRoot: string,
  mutator: (ops: Array<Record<string, unknown>>) => void,
): void {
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
  mutator(reg.operations);
  writeFileSync(regPath, JSON.stringify(reg, null, 2));
}

function misplaceAuthRoute(op: Record<string, unknown>): void {
  if (!Array.isArray(op.subOperations))
    throw new Error("Missing token operations");
  const listRoute = {
    route: "POST /feed/tokens/list",
    direction: "client-to-hub",
    version: 1,
  };
  for (const sub of op.subOperations as Array<Record<string, unknown>>) {
    if (sub.requestKind === "viewer.token.refresh") {
      const current = Array.isArray(sub.bindings) ? sub.bindings : [];
      sub.bindings = [...current, { ...listRoute, audience: "auth" }];
    }
    if (sub.requestKind === "viewer.token.list") {
      sub.bindings = [{ ...listRoute, audience: "feed" }];
    }
  }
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

describe("viewer action evidence", () => {
  test.each([
    "drive:8",
    "drive@acme/app#9",
    "followup@acme/other#8",
    "pickup@acme/app#8",
  ])("refuses malformed or misdirected receiver %s", (receiver) => {
    const sample = structuredClone(actionEvidence);
    const item = sample.payload.inbox.at(0);
    if (!item) throw new Error("Missing sample Inbox card");
    item.decision.receiver = receiver;
    expect(checkSharedRuntimeSemantics(sample).map((v) => v.rule)).toContain(
      "viewer-decision-binding",
    );
  });

  test("refuses a recommendation that names no option", () => {
    const sample = structuredClone(actionEvidence);
    const item = sample.payload.inbox.at(0);
    if (!item) throw new Error("Missing sample Inbox card");
    item.decision.framing.call.recommended = "absent";
    expect(checkSharedRuntimeSemantics(sample).map((v) => v.rule)).toContain(
      "viewer-decision-binding",
    );
  });

  test("expires a merge at either server clock boundary", () => {
    for (const clock of ["payload", "meta"] as const) {
      const sample = structuredClone(actionEvidence);
      const row = sample.payload.rows.at(0);
      if (!row) throw new Error("Missing sample Work row");
      sample[clock].serverTimeMs = row.readinessExpiresAtMs;
      expect(checkSharedRuntimeSemantics(sample).map((v) => v.rule)).toContain(
        "viewer-merge-target",
      );
    }
  });
});

describe("verifyHubProtocolDesign", () => {
  test("requires one correctly named verification row per operation even when prose cites the ID", () => {
    const root = copyProtocolTree();
    try {
      const path = join(
        root,
        "design",
        "hub-protocol",
        "verification-matrix.md",
      );
      const original = readFileSync(path, "utf8");
      const broken = original
        .replace(/^\| `OP-ID-06`.*$/m, "Covered by `OP-ID-06`.")
        .replace(/^\| `OP-SRC-07`.*$/m, "$&\n$&")
        .replace("`legacy.retired` | C |", "`legacy.retired` | D |")
        .replace(
          /^\| `OP-EXT-08` .*?\| D \|/m,
          "| `OP-EXT-08` `auth.session.manage` | D |",
        );
      writeFileSync(path, broken);
      const errors = verifyHubProtocolDesign(root).failures.join("\n");
      expect(errors).toContain(
        "OP-ID-06 is listed in catalog.md but missing from verification-matrix.md",
      );
      expect(errors).toContain("duplicate verification row for OP-SRC-07");
      expect(errors).toContain("OP-EXT-08 expected auth.login.start");
      expect(errors).toContain("OP-HOST-18 risk conflicts with cutover scope");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("verifies all committed schemas, registry entries, accepted/rejected fixtures, trace blocks and operation IDs", () => {
    const summary = verifyHubProtocolDesign(REPO_ROOT);
    expect(summary.failures).toEqual([]);
    expect(summary.schemaCount).toBe(7);
    expect(summary.definitionCount).toBeGreaterThanOrEqual(100);
    expect(summary.registryCount).toBe(102);
    expect(summary.acceptedCount).toBe(132);
    expect(summary.rejectedCount).toBe(115);
    expect(summary.traceBlockCount).toBeGreaterThanOrEqual(54);
    expect(summary.operationCount).toBe(102);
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

  test("fails on tampered route, version, direction, token-list auth binding, or missing alternate reply", () => {
    const tempRoot = copyProtocolTree();
    try {
      mutateRegistry(tempRoot, (ops) => {
        for (const op of ops) {
          if (op.opId === "OP-VIEW-15") {
            op.bindings = [
              {
                route: "POST /feed/fleet/hosts",
                audience: "feed",
                direction: "hub-to-client",
                version: 2,
              },
              {
                route: "POST /feed/hello",
                audience: "auth",
                direction: "client-to-hub",
                version: 1,
              },
            ];
          }
          if (op.opId === "OP-ID-13" && Array.isArray(op.subOperations)) {
            for (const sub of op.subOperations as Array<
              Record<string, unknown>
            >) {
              if (sub.requestKind === "viewer.token.list") {
                sub.bindings = [
                  {
                    route: "POST /feed/tokens/list",
                    audience: "feed",
                    direction: "client-to-hub",
                    version: 1,
                  },
                ];
              }
            }
          }
          if (op.opId === "OP-EFF-02") {
            op.alternateReplies = [];
          }
        }
      });
      const summary = verifyHubProtocolDesign(tempRoot);
      const hasFailure = (needle: string) =>
        summary.failures.some((line) => line.includes(needle));
      expect(hasFailure("OP-VIEW-15: binding version 2 mismatches")).toBe(true);
      expect(
        hasFailure('OP-VIEW-15: binding direction "hub-to-client" mismatches'),
      ).toBe(true);
      expect(
        hasFailure(
          'OP-VIEW-15: binding route "POST /feed/hello" (auth) is not declared',
        ),
      ).toBe(true);
      expect(
        hasFailure(
          'OP-VIEW-15: catalog declares MCP tool "hub_host_capacity" missing exact POST /mcp binding tuple',
        ),
      ).toBe(true);
      expect(
        hasFailure(
          'OP-ID-13: missing exact auth binding tuple for "POST /feed/tokens/list"',
        ),
      ).toBe(true);
      expect(
        hasFailure(
          'OP-EFF-02: catalog declares reply "effect.refused" missing from operation replies/alternateReplies',
        ),
      ).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("fails on OP-EFF-02 feed audience, version 2 with v1 schema, stripped effect.refused schemaRef, or misplaced token-list auth tuple", () => {
    const tempRoot = copyProtocolTree();
    try {
      mutateRegistry(tempRoot, (ops) => {
        for (const op of ops) {
          if (op.opId === "OP-EFF-02") {
            op.audience = "feed";
            op.version = 2;
            op.alternateReplies = [{ kind: "effect.refused" }];
          }
          if (op.opId === "OP-ID-13") misplaceAuthRoute(op);
        }
      });
      const summary = verifyHubProtocolDesign(tempRoot);
      const hasFailure = (needle: string) =>
        summary.failures.some((line) => line.includes(needle));
      expect(
        hasFailure(
          'OP-EFF-02: route "POST /v1/effect/consume" cannot bind to audience "feed"',
        ),
      ).toBe(true);
      expect(
        hasFailure(
          "OP-EFF-02: request schema effects.schema.json#/$defs/effectConsumeRequest version 1 mismatches operation version 2",
        ),
      ).toBe(true);
      expect(
        hasFailure("OP-EFF-02.alternateReplies[0]: missing required schemaRef"),
      ).toBe(true);
      expect(
        hasFailure(
          'OP-EFF-02: catalog declares reply "effect.refused" missing from operation replies/alternateReplies',
        ),
      ).toBe(true);
      expect(
        hasFailure(
          'OP-ID-13.subOperations[0]: binding route "POST /feed/tokens/list" (auth) does not match sub-operation route "POST /feed/tokens/refresh"',
        ),
      ).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("fails when a sub-operation auth binding tuple is moved onto its parent operation", () => {
    const tempRoot = copyProtocolTree();
    try {
      mutateRegistry(tempRoot, (ops) => {
        const op = ops.find((item) => item.opId === "OP-ID-13");
        if (
          !op ||
          !Array.isArray(op.bindings) ||
          !Array.isArray(op.subOperations)
        )
          return;
        op.bindings.push({
          route: "POST /feed/tokens/list",
          audience: "auth",
          direction: "client-to-hub",
          version: 1,
        });
        const listSub = (
          op.subOperations as Array<Record<string, unknown>>
        ).find((sub) => sub.requestKind === "viewer.token.list");
        if (listSub) {
          listSub.bindings = [
            {
              route: "POST /feed/tokens/list",
              audience: "feed",
              direction: "client-to-hub",
              version: 1,
            },
          ];
        }
      });
      const summary = verifyHubProtocolDesign(tempRoot);
      const hasFailure = (needle: string) =>
        summary.failures.some((line) => line.includes(needle));
      expect(
        hasFailure(
          'OP-ID-13: binding route "POST /feed/tokens/list" (auth) does not match parent operation route "POST /feed/tokens/issue"',
        ),
      ).toBe(true);
      expect(
        hasFailure(
          'OP-ID-13: missing exact auth binding tuple for "POST /feed/tokens/list"',
        ),
      ).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("fails when viewer.token.list and viewer.token.refresh routes are swapped under unchanged schemas", () => {
    const tempRoot = copyProtocolTree();
    try {
      mutateRegistry(tempRoot, (ops) => {
        const op = ops.find((item) => item.opId === "OP-ID-13");
        if (!op || !Array.isArray(op.subOperations)) return;
        const subs = op.subOperations as Array<Record<string, unknown>>;
        const refresh = subs.find(
          (s) => s.requestKind === "viewer.token.refresh",
        );
        const list = subs.find((s) => s.requestKind === "viewer.token.list");
        if (!refresh || !list) return;
        const refreshRoute = refresh.route;
        const refreshBindings = refresh.bindings;
        refresh.route = list.route;
        refresh.bindings = list.bindings;
        list.route = refreshRoute;
        list.bindings = refreshBindings;
      });
      const summary = verifyHubProtocolDesign(tempRoot);
      const hasFailure = (needle: string) =>
        summary.failures.some((line) => line.includes(needle));
      expect(
        hasFailure(
          'OP-ID-13: catalog sub-operation "viewer.token.refresh" -> "viewer.token.issued" (at-most-once-no-retry) missing exact route "POST /feed/tokens/refresh"',
        ),
      ).toBe(true);
      expect(
        hasFailure(
          'OP-ID-13: catalog sub-operation "viewer.token.list" -> "viewer.token.list" (read-idempotent) missing exact route "POST /feed/tokens/list"',
        ),
      ).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  test("fails when an extra undeclared viewer.token.refresh sub-operation binds POST /feed/tokens/list alongside valid entries", () => {
    const tempRoot = copyProtocolTree();
    try {
      mutateRegistry(tempRoot, (ops) => {
        const op = ops.find((item) => item.opId === "OP-ID-13");
        if (!op || !Array.isArray(op.subOperations)) return;
        op.subOperations.push({
          route: "POST /feed/tokens/list",
          audience: "feed",
          direction: "client-to-hub",
          idempotencyClass: "at-most-once-no-retry",
          requestKind: "viewer.token.refresh",
          requestSchemaRef:
            "identity.schema.json#/$defs/viewerTokenRefreshRequest",
          replyKind: "viewer.token.issued",
          replySchemaRef: "identity.schema.json#/$defs/viewerTokenIssuedReply",
          bindings: [
            {
              route: "POST /feed/tokens/list",
              audience: "feed",
              direction: "client-to-hub",
              version: 1,
            },
          ],
        });
      });
      const summary = verifyHubProtocolDesign(tempRoot);
      const hasFailure = (needle: string) =>
        summary.failures.some((line) => line.includes(needle));
      expect(
        hasFailure(
          'OP-ID-13: duplicate sibling binding "POST /feed/tokens/list" (feed) on "viewer.token.refresh" (already owned by "viewer.token.list")',
        ),
      ).toBe(true);
      expect(
        hasFailure(
          'OP-ID-13: undeclared sub-operation "viewer.token.refresh" -> "viewer.token.issued" on route "POST /feed/tokens/list"',
        ),
      ).toBe(true);
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });
});
