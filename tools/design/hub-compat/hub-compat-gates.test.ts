import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkHubCompatibility } from "./check.ts";
import { compareSnapshots } from "./compare.ts";
import { parseDeclarations } from "./declarations.ts";
import type {
  ContractSnapshot,
  DeclaredAddition,
  JsonSchema,
  RouteSnapshot,
} from "./types.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

function routeOf(
  name: string,
  replyProps: Record<string, JsonSchema>,
  version = 1,
): RouteSnapshot {
  return {
    name,
    version,
    audiences: ["host"],
    endpoints: [
      {
        method: "POST",
        path: `/v1/${name.replaceAll(".", "/")}`,
        listener: "host",
        direction: "client-to-hub",
      },
    ],
    request: {
      kind: name,
      schema: {
        type: "object",
        required: ["kind", "v", "id", "payload"],
        properties: {
          kind: { const: name },
          v: { const: version },
          id: { type: "string" },
          payload: {
            type: "object",
            required: [],
            properties: {},
            additionalProperties: false,
          },
        },
        additionalProperties: false,
      },
    },
    replies: [
      {
        kind: name,
        schema: {
          type: "object",
          required: ["kind", "v", "id", "replyTo", "payload"],
          properties: {
            kind: { const: name },
            v: { const: version },
            id: { type: "string" },
            replyTo: { type: "string" },
            payload: {
              type: "object",
              required: ["ok"],
              properties: { ok: { type: "boolean" }, ...replyProps },
              additionalProperties: false,
            },
          },
          additionalProperties: false,
        },
      },
    ],
    deliveries: [],
  };
}

function snap(
  routes: Record<string, RouteSnapshot>,
  gates: ContractSnapshot["gates"],
  id = "hub-v0.500.0",
): ContractSnapshot {
  return {
    schemaVersion: 1,
    id,
    kind: "release",
    commit: "1".repeat(40),
    releasedAt: "2027-01-10",
    gates,
    definitions: {},
    routes,
  };
}

test("declaration gate must exist in the current contract (capability, version, and header)", () => {
  const current = snap(
    { "work.ping@v1": routeOf("work.ping", { hint: { type: "string" } }) },
    {
      capabilities: ["work.read"],
      headers: ["x-jig-known"],
      versions: { "work.ping": [1] },
    },
  );

  // Unknown capability is refused.
  const badCap = parseDeclarations(
    {
      version: 1,
      additions: [
        {
          route: "work.ping",
          version: 1,
          message: "work.ping",
          path: "$.payload.hint",
          change: "field",
          gate: { kind: "capability", name: "work.nonexistent.v1" },
          reason: "test",
        },
      ],
    },
    current,
  );
  expect(badCap.errors.some((e) => e.includes("work.nonexistent.v1"))).toBe(
    true,
  );

  // Unknown message version is refused.
  const badVer = parseDeclarations(
    {
      version: 1,
      additions: [
        {
          route: "work.ping",
          version: 1,
          message: "work.ping",
          path: "$.payload.hint",
          change: "field",
          gate: { kind: "version", version: 2 },
          reason: "test",
        },
      ],
    },
    current,
  );
  expect(badVer.errors.some((e) => e.includes("no version 2"))).toBe(true);

  // Unknown opt-in header is refused.
  const badHeader = parseDeclarations(
    {
      version: 1,
      additions: [
        {
          route: "work.ping",
          version: 1,
          message: "work.ping",
          path: "$.payload.hint",
          change: "field",
          gate: { kind: "header", name: "x-jig-not-real", value: "1" },
          reason: "test",
        },
      ],
    },
    current,
  );
  expect(badHeader.errors.some((e) => e.includes("x-jig-not-real"))).toBe(true);

  // Removed gate kind `request-field` is refused.
  const badKind = parseDeclarations(
    {
      version: 1,
      additions: [
        {
          route: "work.ping",
          version: 1,
          message: "work.ping",
          path: "$.payload.hint",
          change: "field",
          gate: { kind: "request-field", path: "$.payload.includeHint" },
          reason: "test",
        },
      ],
    },
    current,
  );
  expect(badKind.errors.length).toBeGreaterThan(0);
});

test("declaration fails when the stored older copy already knows its gate (capability, version, or header)", () => {
  const before = snap(
    { "work.ping@v1": routeOf("work.ping", {}) },
    {
      capabilities: ["work.read"],
      headers: ["x-jig-old"],
      versions: { "work.ping": [1] },
    },
    "hub-v0.500.0",
  );
  const after = snap(
    { "work.ping@v1": routeOf("work.ping", { hint: { type: "string" } }) },
    {
      capabilities: ["work.read", "work.hint.v1"],
      headers: ["x-jig-old", "x-jig-hint"],
      versions: { "work.ping": [1, 2] },
    },
  );

  // Gating on a capability the older release already knows fails.
  const leakedCap: DeclaredAddition = {
    route: "work.ping",
    version: 1,
    message: "work.ping",
    path: "$.payload.hint",
    change: "field",
    gate: { kind: "capability", name: "work.read" },
    reason: "claims to gate on an existing capability",
  };
  const capFindings = compareSnapshots(before, after, [leakedCap]);
  expect(capFindings.length).toBe(1);
  expect(capFindings[0]?.problem).toContain("already known by hub-v0.500.0");

  // Gating on a message version the older release already speaks fails.
  const leakedVer: DeclaredAddition = {
    route: "work.ping",
    version: 1,
    message: "work.ping",
    path: "$.payload.hint",
    change: "field",
    gate: { kind: "version", version: 1 },
    reason: "claims to gate on v1",
  };
  const verFindings = compareSnapshots(before, after, [leakedVer]);
  expect(verFindings.length).toBe(1);
  expect(verFindings[0]?.problem).toContain("already spoken by hub-v0.500.0");

  // Gating on a header the older release already knows fails.
  const leakedHeader: DeclaredAddition = {
    route: "work.ping",
    version: 1,
    message: "work.ping",
    path: "$.payload.hint",
    change: "field",
    gate: { kind: "header", name: "x-jig-old", value: "1" },
    reason: "claims to gate on an old header",
  };
  const hdrFindings = compareSnapshots(before, after, [leakedHeader]);
  expect(hdrFindings.length).toBe(1);
  expect(hdrFindings[0]?.problem).toContain("already known by hub-v0.500.0");

  // Gating on a genuinely NEW capability or header passes!
  expect(
    compareSnapshots(before, after, [
      { ...leakedCap, gate: { kind: "capability", name: "work.hint.v1" } },
    ]),
  ).toEqual([]);
  expect(
    compareSnapshots(before, after, [
      {
        ...leakedHeader,
        gate: { kind: "header", name: "x-jig-hint", value: "1" },
      },
    ]),
  ).toEqual([]);
});

test("declaration that matches no difference against any active release fails as stale", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-compat-stale-decl-"));
  try {
    const compatDir = join(dir, "packages", "protocol", "compatibility");
    const releasesDir = join(compatDir, "releases");
    mkdirSync(releasesDir, { recursive: true });
    // Copy baseline (needs reviewLogins), plus add a second unused declaration on a path with no difference.
    const baseline = readFileSync(
      join(
        REPO_ROOT,
        "packages",
        "protocol",
        "compatibility",
        "releases",
        "baseline-5f77882da9.json",
      ),
      "utf8",
    );
    writeFileSync(join(releasesDir, "baseline-5f77882da9.json"), baseline);
    writeFileSync(
      join(compatDir, "declared-additions.json"),
      JSON.stringify(
        {
          version: 1,
          additions: [
            {
              route: "viewer.hello",
              version: 1,
              message: "viewer.hello",
              path: "$.payload.reviewLogins",
              change: "field",
              gate: { kind: "header", name: "x-jig-review-logins", value: "1" },
              reason: "Used by baseline diff.",
            },
            {
              route: "viewer.hello",
              version: 1,
              message: "viewer.hello",
              path: "$.payload.staleUnusedField",
              change: "field",
              gate: { kind: "header", name: "x-jig-review-logins", value: "1" },
              reason: "Matches nothing in baseline vs main.",
            },
          ],
        },
        null,
        2,
      ),
    );
    const report = checkHubCompatibility(REPO_ROOT, {
      compatDir,
      today: Temporal.PlainDate.from("2027-01-02"),
    });
    expect(report.declarationErrors.length).toBe(1);
    expect(report.declarationErrors[0]).toContain("matches no difference");
    expect(report.declarationErrors[0]).toContain("staleUnusedField");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
