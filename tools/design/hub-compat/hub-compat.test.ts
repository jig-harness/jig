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
import { expectSpawnExit } from "../../../lib/test-helpers/expect-spawn-exit.ts";
import { mountedRoutes } from "../../../packages/hub/src/server/routes.ts";
import { checkHubCompatibility } from "./check.ts";
import { compareSnapshots } from "./compare.ts";
import { parseDeclarations } from "./declarations.ts";
import { recordReleaseSnapshot } from "./record.ts";
import { extractCurrentSnapshot } from "./snapshot.ts";
import type {
  ContractSnapshot,
  DeclaredAddition,
  JsonSchema,
  RouteSnapshot,
} from "./types.ts";
import { activeSnapshots, COMPATIBILITY_WINDOW_DAYS } from "./window.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

function makeSnapshot(
  routes: Record<string, RouteSnapshot>,
  overrides: Partial<ContractSnapshot> = {},
): ContractSnapshot {
  const versions: Record<string, number[]> = {};
  for (const r of Object.values(routes)) {
    const list = versions[r.name] ?? [];
    if (!list.includes(r.version)) list.push(r.version);
    versions[r.name] = list.sort((a, b) => a - b);
  }
  return {
    schemaVersion: 1,
    id: overrides.id ?? "release-1",
    kind: overrides.kind ?? "release",
    commit: overrides.commit ?? "1".repeat(40),
    releasedAt: overrides.releasedAt ?? "2027-01-01",
    gates: overrides.gates ?? {
      capabilities: [],
      headers: [],
      versions,
    },
    definitions: overrides.definitions ?? {},
    routes,
  };
}

function simpleRoute(
  name: string,
  requestPayload: JsonSchema,
  replyPayload: JsonSchema,
  options: {
    version?: number;
    audiences?: string[];
    deliveries?: RouteSnapshot["deliveries"];
  } = {},
): RouteSnapshot {
  const version = options.version ?? 1;
  return {
    name,
    version,
    audiences: options.audiences ?? ["host"],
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
          id: { type: "string", minLength: 1, maxLength: 128 },
          payload: requestPayload,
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
            id: { type: "string", minLength: 1, maxLength: 128 },
            replyTo: { type: "string", minLength: 1, maxLength: 128 },
            payload: replyPayload,
          },
          additionalProperties: false,
        },
      },
    ],
    deliveries: options.deliveries ?? [],
  };
}

const baseReqPayload: JsonSchema = {
  type: "object",
  required: ["workId"],
  properties: {
    workId: { type: "string", minLength: 1, maxLength: 64 },
    status: { type: "string", enum: ["open", "closed"] },
    count: { type: "integer", minimum: 0, maximum: 100 },
  },
  additionalProperties: false,
};

const baseReplyPayload: JsonSchema = {
  type: "object",
  required: ["ok", "state"],
  properties: {
    ok: { type: "boolean" },
    state: { type: "string", enum: ["ready", "paused"] },
    note: { type: "string", maxLength: 200 },
  },
  additionalProperties: false,
};

// --- AC1: machine-to-hub requests ---

test("AC1: a new required field in a request fails with route, field, release and remedy", () => {
  const before = makeSnapshot(
    {
      "work.ping@v1": simpleRoute(
        "work.ping",
        baseReqPayload,
        baseReplyPayload,
      ),
    },
    { id: "hub-v0.500.0", releasedAt: "2027-01-10" },
  );
  const after = makeSnapshot({
    "work.ping@v1": simpleRoute(
      "work.ping",
      {
        ...baseReqPayload,
        required: ["workId", "extra"],
        properties: {
          ...(baseReqPayload.properties as Record<string, JsonSchema>),
          extra: { type: "string" },
        },
      },
      baseReplyPayload,
    ),
  });
  const findings = compareSnapshots(before, after, []);
  expect(findings.length).toBe(1);
  const f = findings[0];
  expect(f?.direction).toBe("machine-to-hub");
  expect(f?.route).toBe("work.ping@v1");
  expect(f?.path).toBe("$.payload.extra");
  expect(f?.releaseId).toBe("hub-v0.500.0");
  expect(f?.problem).toContain("required");
  expect(f?.remedy).toContain("optional");
});

test("AC1: a new optional field in a request passes", () => {
  const before = makeSnapshot({
    "work.ping@v1": simpleRoute("work.ping", baseReqPayload, baseReplyPayload),
  });
  const after = makeSnapshot({
    "work.ping@v1": simpleRoute(
      "work.ping",
      {
        ...baseReqPayload,
        properties: {
          ...(baseReqPayload.properties as Record<string, JsonSchema>),
          extra: { type: "string" },
        },
      },
      baseReplyPayload,
    ),
  });
  expect(compareSnapshots(before, after, [])).toEqual([]);
});

test("AC1: a new request route passes while removing an existing route or field fails", () => {
  const before = makeSnapshot({
    "work.ping@v1": simpleRoute("work.ping", baseReqPayload, baseReplyPayload),
  });
  const withNewRoute = makeSnapshot({
    "work.ping@v1": simpleRoute("work.ping", baseReqPayload, baseReplyPayload),
    "work.pong@v1": simpleRoute("work.pong", baseReqPayload, baseReplyPayload),
  });
  expect(compareSnapshots(before, withNewRoute, [])).toEqual([]);

  const withoutRoute = makeSnapshot({});
  const removedFindings = compareSnapshots(before, withoutRoute, []);
  expect(removedFindings.length).toBe(1);
  expect(removedFindings[0]?.route).toBe("work.ping@v1");

  const { status: _dropped, ...remaining } =
    baseReqPayload.properties as Record<string, JsonSchema>;
  const withoutField = makeSnapshot({
    "work.ping@v1": simpleRoute(
      "work.ping",
      { ...baseReqPayload, properties: remaining },
      baseReplyPayload,
    ),
  });
  const fieldFindings = compareSnapshots(before, withoutField, []);
  expect(fieldFindings.length).toBe(1);
  expect(fieldFindings[0]?.path).toBe("$.payload.status");
});

// --- AC2: hub-to-machine answers ---

test("AC2: a removed field or field made optional in an answer fails", () => {
  const before = makeSnapshot(
    {
      "work.ping@v1": simpleRoute(
        "work.ping",
        baseReqPayload,
        baseReplyPayload,
      ),
    },
    { id: "hub-v0.500.0" },
  );
  const { note: _removedOpt, ...withoutNote } =
    baseReplyPayload.properties as Record<string, JsonSchema>;
  const removedOptional = makeSnapshot({
    "work.ping@v1": simpleRoute("work.ping", baseReqPayload, {
      ...baseReplyPayload,
      properties: withoutNote,
    }),
  });
  const optFindings = compareSnapshots(before, removedOptional, []);
  expect(optFindings.length).toBe(1);
  expect(optFindings[0]?.direction).toBe("hub-to-machine");
  expect(optFindings[0]?.path).toBe("$.payload.note");
  expect(optFindings[0]?.releaseId).toBe("hub-v0.500.0");

  const madeOptional = makeSnapshot({
    "work.ping@v1": simpleRoute("work.ping", baseReqPayload, {
      ...baseReplyPayload,
      required: ["ok"],
    }),
  });
  const reqFindings = compareSnapshots(before, madeOptional, []);
  expect(reqFindings.length).toBe(1);
  expect(reqFindings[0]?.path).toBe("$.payload.state");
  expect(reqFindings[0]?.problem).toContain("optional");
});

test("AC2: an undeclared new field in an answer fails, and passes once declared", () => {
  const before = makeSnapshot(
    {
      "work.ping@v1": simpleRoute(
        "work.ping",
        baseReqPayload,
        baseReplyPayload,
      ),
    },
    { id: "hub-v0.500.0" },
  );
  const after = makeSnapshot({
    "work.ping@v1": simpleRoute("work.ping", baseReqPayload, {
      ...baseReplyPayload,
      properties: {
        ...(baseReplyPayload.properties as Record<string, JsonSchema>),
        hint: { type: "string" },
      },
    }),
  });
  const undeclared = compareSnapshots(before, after, []);
  expect(undeclared.length).toBe(1);
  expect(undeclared[0]?.direction).toBe("hub-to-machine");
  expect(undeclared[0]?.path).toBe("$.payload.hint");
  expect(undeclared[0]?.releaseId).toBe("hub-v0.500.0");
  expect(undeclared[0]?.remedy).toContain("declared-additions.json");

  const declaration: DeclaredAddition = {
    route: "work.ping",
    version: 1,
    message: "work.ping",
    path: "$.payload.hint",
    change: "field",
    gate: { kind: "capability", name: "work.hint.v1" },
    reason: "Sent only to machines that announced work.hint.v1 at sign-in.",
  };
  expect(compareSnapshots(before, after, [declaration])).toEqual([]);

  // A newly required field on the same version still fails even when declared.
  const requiredNew = makeSnapshot({
    "work.ping@v1": simpleRoute("work.ping", baseReqPayload, {
      ...baseReplyPayload,
      required: ["ok", "state", "hint"],
      properties: {
        ...(baseReplyPayload.properties as Record<string, JsonSchema>),
        hint: { type: "string" },
      },
    }),
  });
  const reqFindings = compareSnapshots(before, requiredNew, [declaration]);
  expect(reqFindings.length).toBeGreaterThan(0);
  expect(reqFindings.some((f) => f.path === "$.payload.hint")).toBe(true);
});

// --- AC3: narrower request values & undeclared new answer values ---

test("AC3: a narrower value in a request fails, while a wider value passes", () => {
  const before = makeSnapshot({
    "work.ping@v1": simpleRoute("work.ping", baseReqPayload, baseReplyPayload),
  });
  const narrowerEnum = makeSnapshot({
    "work.ping@v1": simpleRoute(
      "work.ping",
      {
        ...baseReqPayload,
        properties: {
          ...(baseReqPayload.properties as Record<string, JsonSchema>),
          status: { type: "string", enum: ["open"] },
        },
      },
      baseReplyPayload,
    ),
  });
  expect(compareSnapshots(before, narrowerEnum, []).length).toBe(1);

  const narrowerBounds = makeSnapshot({
    "work.ping@v1": simpleRoute(
      "work.ping",
      {
        ...baseReqPayload,
        properties: {
          ...(baseReqPayload.properties as Record<string, JsonSchema>),
          count: { type: "integer", minimum: 1, maximum: 50 },
        },
      },
      baseReplyPayload,
    ),
  });
  expect(compareSnapshots(before, narrowerBounds, []).length).toBe(2);

  const widerRequest = makeSnapshot({
    "work.ping@v1": simpleRoute(
      "work.ping",
      {
        ...baseReqPayload,
        properties: {
          ...(baseReqPayload.properties as Record<string, JsonSchema>),
          status: { type: "string", enum: ["open", "closed", "paused"] },
          count: { type: "integer", minimum: 0, maximum: 500 },
        },
      },
      baseReplyPayload,
    ),
  });
  expect(compareSnapshots(before, widerRequest, [])).toEqual([]);
});

test("AC3: an undeclared new enum value or union variant in an answer fails, and passes once declared", () => {
  const before = makeSnapshot({
    "work.ping@v1": simpleRoute("work.ping", baseReqPayload, {
      ...baseReplyPayload,
      properties: {
        ...(baseReplyPayload.properties as Record<string, JsonSchema>),
        entries: {
          type: "array",
          items: {
            anyOf: [
              {
                type: "object",
                required: ["kind", "text"],
                properties: {
                  kind: { const: "created" },
                  text: { type: "string" },
                },
                additionalProperties: false,
              },
            ],
          },
        },
      },
    }),
  });
  const after = makeSnapshot({
    "work.ping@v1": simpleRoute("work.ping", baseReqPayload, {
      ...baseReplyPayload,
      properties: {
        ...(baseReplyPayload.properties as Record<string, JsonSchema>),
        state: { type: "string", enum: ["ready", "paused", "draining"] },
        entries: {
          type: "array",
          items: {
            anyOf: [
              {
                type: "object",
                required: ["kind", "text"],
                properties: {
                  kind: { const: "created" },
                  text: { type: "string" },
                },
                additionalProperties: false,
              },
              {
                type: "object",
                required: ["kind", "taskId"],
                properties: {
                  kind: { const: "task-added" },
                  taskId: { type: "string" },
                },
                additionalProperties: false,
              },
            ],
          },
        },
      },
    }),
  });

  const undeclared = compareSnapshots(before, after, []);
  expect(undeclared.length).toBe(2);
  expect(undeclared.some((f) => f.path === "$.payload.state")).toBe(true);
  expect(undeclared.some((f) => f.path === "$.payload.entries[]")).toBe(true);

  const declarations: DeclaredAddition[] = [
    {
      route: "work.ping",
      version: 1,
      message: "work.ping",
      path: "$.payload.state",
      change: "value",
      value: "draining",
      gate: { kind: "capability", name: "work.drain.v1" },
      reason: "Sent only to machines that announced work.drain.v1.",
    },
    {
      route: "work.ping",
      version: 1,
      message: "work.ping",
      path: "$.payload.entries[]",
      change: "variant",
      discriminator: { field: "kind", value: "task-added" },
      gate: { kind: "header", name: "x-jig-tasks", value: "1" },
      reason: "Sent only when the caller sends x-jig-tasks: 1.",
    },
  ];
  expect(compareSnapshots(before, after, declarations)).toEqual([]);
});

// --- AC5: 8-week clock window and baseline lifecycle ---

test("AC5: a release copy is used at exactly 8 weeks and no longer a day later; baseline stays until a release replaces it", () => {
  expect(COMPATIBILITY_WINDOW_DAYS).toBe(56);
  const baseline = makeSnapshot(
    {},
    {
      id: "5f77882da9",
      kind: "baseline",
      releasedAt: "2026-12-31",
    },
  );

  // Without any release, the baseline stays active even more than a year later.
  const muchLater = Temporal.PlainDate.from("2028-06-15");
  expect(activeSnapshots([baseline], muchLater).map((s) => s.id)).toEqual([
    "5f77882da9",
  ]);

  // Once a release exists, it replaces the baseline.
  const rel = makeSnapshot(
    {},
    {
      id: "hub-v0.500.0",
      kind: "release",
      releasedAt: "2027-01-10",
    },
  );
  const atDay0 = Temporal.PlainDate.from("2027-01-10");
  expect(activeSnapshots([baseline, rel], atDay0).map((s) => s.id)).toEqual([
    "hub-v0.500.0",
  ]);

  // Exactly 8 weeks (56 whole days) after 2027-01-10 is 2027-03-07.
  const at8Weeks = Temporal.PlainDate.from("2027-03-07");
  expect(activeSnapshots([baseline, rel], at8Weeks).map((s) => s.id)).toEqual([
    "hub-v0.500.0",
  ]);

  // One day later (57 days = 2027-03-08), the release copy has lapsed.
  const oneDayLater = Temporal.PlainDate.from("2027-03-08");
  expect(activeSnapshots([baseline, rel], oneDayLater)).toEqual([]);
});

// --- AC6: one documented command stores the copy of a new release ---

test("AC6: recordReleaseSnapshot writes a valid release copy and checkHubCompatibility reads it", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-compat-record-"));
  try {
    const compatDir = join(dir, "packages", "protocol", "compatibility");
    mkdirSync(join(compatDir, "releases"), { recursive: true });
    writeFileSync(
      join(compatDir, "declared-additions.json"),
      JSON.stringify({ version: 1, additions: [] }, null, 2),
    );
    const written = recordReleaseSnapshot(REPO_ROOT, {
      id: "hub-v0.500.0",
      kind: "release",
      releasedAt: "2027-02-01",
      commit: "HEAD",
      outDir: join(compatDir, "releases"),
    });
    expect(written.path).toEndWith("hub-v0.500.0.json");
    const parsed = JSON.parse(
      readFileSync(written.path, "utf8"),
    ) as ContractSnapshot;
    expect(parsed.id).toBe("hub-v0.500.0");
    expect(parsed.kind).toBe("release");
    expect(parsed.releasedAt).toBe("2027-02-01");
    expect(Object.keys(parsed.routes)).toContain("host.hello@v1");
    expect(Object.keys(parsed.routes)).toContain("host.hello@v2");
    expect(Object.keys(parsed.routes)).toContain("topic.read@v1");
    expect(Object.keys(parsed.routes)).toContain("task.write@v1");

    // Refuses to overwrite an existing release copy without --force.
    expect(() =>
      recordReleaseSnapshot(REPO_ROOT, {
        id: "hub-v0.500.0",
        kind: "release",
        releasedAt: "2027-02-01",
        commit: "HEAD",
        outDir: join(compatDir, "releases"),
      }),
    ).toThrow(/already exists/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- AC4: live repository completeness & baseline pass ---

test("AC4: current contract covers every mounted machine route and passes against baseline 5f77882da9", () => {
  const current = extractCurrentSnapshot({
    id: "current",
    kind: "release",
    commit: "0".repeat(40),
    releasedAt: "2027-01-02",
  });
  const routeKeys = new Set(Object.keys(current.routes));

  // Every route mounted on host or feed for machine audiences must be covered.
  const machineAudiences = new Set(["host", "integration", "cli", "mcp"]);
  for (const listener of ["host", "feed"] as const) {
    for (const { route } of mountedRoutes(listener)) {
      if (route.audience === "native" || !machineAudiences.has(route.audience))
        continue;
      const baseName = route.name.replace(/\.v\d+$/, "");
      const key = `${baseName}@v${route.contract.version}`;
      expect(routeKeys.has(key)).toBe(true);
    }
  }

  // Local worker, admin, and browser-only routes are excluded.
  expect(routeKeys.has("pickup.execute@v1")).toBe(false);
  expect(routeKeys.has("admin.stop@v1")).toBe(false);
  expect(routeKeys.has("task.list@v1")).toBe(false);
  expect(routeKeys.has("health.caching@v1")).toBe(false);

  // Live repository passes with at least one active stored copy (baseline or release).
  const live = checkHubCompatibility(REPO_ROOT, {
    today: Temporal.PlainDate.from("2027-01-02"),
  });
  expect(live.failures).toEqual([]);
  expect(live.comparedReleases.length).toBeGreaterThanOrEqual(1);

  // Fixture pinning baseline 5f77882da9 stays green even after future releases are recorded.
  const fixtureDir = mkdtempSync(join(tmpdir(), "jig-hub-compat-ac4-"));
  try {
    const compatDir = join(fixtureDir, "compat");
    mkdirSync(join(compatDir, "releases"), { recursive: true });
    const repoCompat = join(REPO_ROOT, "packages", "protocol", "compatibility");
    writeFileSync(
      join(compatDir, "releases", "baseline-5f77882da9.json"),
      readFileSync(
        join(repoCompat, "releases", "baseline-5f77882da9.json"),
        "utf8",
      ),
    );
    writeFileSync(
      join(compatDir, "declared-additions.json"),
      readFileSync(join(repoCompat, "declared-additions.json"), "utf8"),
    );
    const report = checkHubCompatibility(REPO_ROOT, {
      compatDir,
      today: Temporal.PlainDate.from("2027-01-02"),
    });
    expect(report.failures).toEqual([]);
    expect(report.comparedReleases).toEqual(["5f77882da9"]);
  } finally {
    rmSync(fixtureDir, { recursive: true, force: true });
  }
});

// --- Declaration validation ---

test("parseDeclarations rejects malformed entries and unknown routes", () => {
  const current = makeSnapshot({
    "work.ping@v1": simpleRoute("work.ping", baseReqPayload, baseReplyPayload),
  });
  const bad = parseDeclarations(
    {
      version: 1,
      additions: [
        {
          route: "nonexistent.call",
          version: 1,
          message: "nonexistent.call",
          path: "$.payload.foo",
          change: "field",
          gate: { kind: "capability", name: "cap.v1" },
          reason: "test",
        },
      ],
    },
    current,
  );
  expect(bad.errors.length).toBeGreaterThan(0);
});

// --- AC7 & AC8: gate failure exit code & protocol README ---

test("AC7: check CLI exits 1 and reports remedy when a stored release copy rejects the current contract", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-compat-fail-"));
  try {
    const compatDir = join(dir, "packages", "protocol", "compatibility");
    mkdirSync(join(compatDir, "releases"), { recursive: true });
    writeFileSync(
      join(compatDir, "declared-additions.json"),
      JSON.stringify({ version: 1, additions: [] }, null, 2),
    );
    // Copy the real baseline without declaring reviewLogins -> must fail!
    const baselineBytes = readFileSync(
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
    writeFileSync(
      join(compatDir, "releases", "baseline-5f77882da9.json"),
      baselineBytes,
    );
    const script = join(REPO_ROOT, "tools", "design", "hub-compat", "check.ts");
    const run = Bun.spawnSync(
      [
        process.execPath,
        script,
        "--compat-dir",
        compatDir,
        "--date",
        "2027-01-02",
      ],
      { cwd: REPO_ROOT },
    );
    expectSpawnExit(run, 1, "hub-compat undeclared reply field");
    const stderr = run.stderr.toString();
    expect(stderr).toContain("viewer.hello");
    expect(stderr).toContain("reviewLogins");
    expect(stderr).toContain("5f77882da9");
    expect(stderr).toContain("declared-additions.json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AC1/AC2/AC3 edge cases: request declarations do not waive breakage, hub deliveries are checked, and $refs follow direction", () => {
  const beforeDefs: Record<string, JsonSchema> = {
    "shared.schema.json#/$defs/metrics": {
      type: "object",
      required: ["tokens"],
      properties: { tokens: { type: "integer", minimum: 0 } },
      additionalProperties: false,
    },
  };
  const afterDefs: Record<string, JsonSchema> = {
    "shared.schema.json#/$defs/metrics": {
      type: "object",
      required: ["tokens"],
      properties: {
        tokens: { type: "integer", minimum: 0 },
        cacheMisses: { type: "integer", minimum: 0 },
      },
      additionalProperties: false,
    },
  };
  const reqOnly = makeSnapshot(
    {
      "work.result@v1": simpleRoute(
        "work.result",
        {
          type: "object",
          required: ["usage"],
          properties: { usage: { $ref: "shared.schema.json#/$defs/metrics" } },
          additionalProperties: false,
        },
        baseReplyPayload,
      ),
    },
    { definitions: beforeDefs },
  );
  const reqOnlyAfter = makeSnapshot(
    {
      "work.result@v1": simpleRoute(
        "work.result",
        {
          type: "object",
          required: ["usage"],
          properties: { usage: { $ref: "shared.schema.json#/$defs/metrics" } },
          additionalProperties: false,
        },
        baseReplyPayload,
      ),
    },
    { definitions: afterDefs },
  );
  // Adding optional cacheMisses to $defs/metrics used only in a request passes.
  expect(compareSnapshots(reqOnly, reqOnlyAfter, [])).toEqual([]);

  // The same $defs/metrics used in a hub reply fails unless declared!
  const repBefore = makeSnapshot(
    {
      "work.show@v1": simpleRoute("work.show", baseReqPayload, {
        type: "object",
        required: ["usage"],
        properties: { usage: { $ref: "shared.schema.json#/$defs/metrics" } },
        additionalProperties: false,
      }),
    },
    { definitions: beforeDefs },
  );
  const repAfter = makeSnapshot(
    {
      "work.show@v1": simpleRoute("work.show", baseReqPayload, {
        type: "object",
        required: ["usage"],
        properties: { usage: { $ref: "shared.schema.json#/$defs/metrics" } },
        additionalProperties: false,
      }),
    },
    { definitions: afterDefs },
  );
  const repFindings = compareSnapshots(repBefore, repAfter, []);
  expect(repFindings.length).toBe(1);
  expect(repFindings[0]?.path).toBe("$.payload.usage.cacheMisses");

  // Hub deliveries (host.feed) fail on an undeclared new event and pass when declared.
  const delBefore = makeSnapshot({
    "host.feed@v1": simpleRoute("host.feed", baseReqPayload, baseReplyPayload, {
      deliveries: [
        {
          kind: "work.offered",
          schema: {
            type: "object",
            required: ["kind"],
            properties: { kind: { const: "work.offered" } },
            additionalProperties: false,
          },
        },
      ],
    }),
  });
  const delAfter = makeSnapshot({
    "host.feed@v1": simpleRoute("host.feed", baseReqPayload, baseReplyPayload, {
      deliveries: [
        {
          kind: "work.offered",
          schema: {
            type: "object",
            required: ["kind"],
            properties: { kind: { const: "work.offered" } },
            additionalProperties: false,
          },
        },
        {
          kind: "host.update.requested",
          schema: {
            type: "object",
            required: ["kind"],
            properties: { kind: { const: "host.update.requested" } },
            additionalProperties: false,
          },
        },
      ],
    }),
  });
  expect(compareSnapshots(delBefore, delAfter, []).length).toBe(1);
  expect(
    compareSnapshots(delBefore, delAfter, [
      {
        route: "host.feed",
        version: 1,
        message: "host.update.requested",
        path: "$",
        change: "variant",
        discriminator: { field: "kind", value: "host.update.requested" },
        gate: { kind: "capability", name: "host.update.v1" },
        reason: "Sent only to machines that announced host.update.v1.",
      },
    ]),
  ).toEqual([]);
});

test("AC5 end-to-end: checkHubCompatibility enforces a release on day 56 and drops it on day 57, and fails closed with no snapshots", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-compat-clock-"));
  try {
    const compatDir = join(dir, "packages", "protocol", "compatibility");
    const releasesDir = join(compatDir, "releases");
    mkdirSync(releasesDir, { recursive: true });
    writeFileSync(
      join(compatDir, "declared-additions.json"),
      JSON.stringify({ version: 1, additions: [] }, null, 2),
    );
    // Empty releases directory fails closed.
    const emptyReport = checkHubCompatibility(REPO_ROOT, {
      compatDir,
      today: Temporal.PlainDate.from("2027-03-07"),
    });
    expect(emptyReport.failures.length).toBeGreaterThan(0);

    // Put a release snapshot based on 5f77882da9 dated 2027-01-10 (lacks reviewLogins).
    const baseline = JSON.parse(
      readFileSync(
        join(
          REPO_ROOT,
          "packages",
          "protocol",
          "compatibility",
          "releases",
          "baseline-5f77882da9.json",
        ),
        "utf8",
      ),
    ) as ContractSnapshot;
    const rel: ContractSnapshot = {
      ...baseline,
      id: "hub-v0.500.0",
      kind: "release",
      releasedAt: "2027-01-10",
    };
    writeFileSync(join(releasesDir, "hub-v0.500.0.json"), JSON.stringify(rel));

    // At exactly 8 weeks (56 days = 2027-03-07), the release is used and blocks undeclared reviewLogins.
    const day56 = checkHubCompatibility(REPO_ROOT, {
      compatDir,
      today: Temporal.PlainDate.from("2027-03-07"),
    });
    expect(day56.comparedReleases).toEqual(["hub-v0.500.0"]);
    expect(day56.findings.length).toBe(1);
    expect(day56.findings[0]?.path).toBe("$.payload.reviewLogins");

    // One day later (57 days = 2027-03-08), the release has lapsed and no longer blocks.
    const day57 = checkHubCompatibility(REPO_ROOT, {
      compatDir,
      today: Temporal.PlainDate.from("2027-03-08"),
    });
    expect(day57.comparedReleases).toEqual([]);
    expect(day57.skippedReleases).toEqual(["hub-v0.500.0"]);
    expect(day57.failures).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AC6 CLI: bun tools/design/hub-compat/record.ts stores a new release copy", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-compat-cli-record-"));
  try {
    const outDir = join(dir, "releases");
    const script = join(
      REPO_ROOT,
      "tools",
      "design",
      "hub-compat",
      "record.ts",
    );
    const run = Bun.spawnSync(
      [
        process.execPath,
        script,
        "--id",
        "hub-v0.501.0",
        "--date",
        "2027-02-10",
        "--commit",
        "HEAD",
        "--out-dir",
        outDir,
      ],
      { cwd: REPO_ROOT },
    );
    expectSpawnExit(run, 0, "record.ts CLI");
    const saved = JSON.parse(
      readFileSync(join(outDir, "hub-v0.501.0.json"), "utf8"),
    ) as ContractSnapshot;
    expect(saved.id).toBe("hub-v0.501.0");
    expect(saved.releasedAt).toBe("2027-02-10");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("AC8: design/hub-protocol/README.md states the compatibility rule, example declaration and record command", () => {
  const readme = readFileSync(
    join(REPO_ROOT, "design", "hub-protocol", "README.md"),
    "utf8",
  );
  expect(readme).toContain("## Compatibility across releases");
  expect(readme).toContain("declared-additions.json");
  expect(readme).toContain("tools/design/hub-compat/record.ts");
  expect(readme).toContain("8 weeks");
});
