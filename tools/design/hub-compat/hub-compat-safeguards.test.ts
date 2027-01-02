import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkHubCompatibility } from "./check.ts";
import { compareSnapshots } from "./compare.ts";
import { collectKnownHeadersFromRoot } from "./headers.ts";
import { extractCurrentSnapshot } from "./snapshot.ts";
import type {
  ContractSnapshot,
  DeclaredAddition,
  EndpointSnapshot,
  JsonSchema,
  RouteSnapshot,
} from "./types.ts";
import { loadSnapshots } from "./window.ts";

const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

function makeSnap(
  routes: Record<string, RouteSnapshot>,
  gates: Partial<ContractSnapshot["gates"]> = {},
): ContractSnapshot {
  const versions: Record<string, number[]> = {};
  for (const r of Object.values(routes)) {
    versions[r.name] = [...new Set([...(versions[r.name] ?? []), r.version])];
  }
  return {
    schemaVersion: 1,
    id: "hub-v0.500.0",
    kind: "release",
    commit: "a".repeat(40),
    releasedAt: "2027-01-01",
    gates: {
      capabilities: gates.capabilities ?? [],
      headers: gates.headers ?? [],
      versions: gates.versions ?? versions,
    },
    definitions: {},
    routes,
  };
}

function makeRoute(
  name: string,
  opts: {
    req?: JsonSchema;
    rep?: JsonSchema;
    extraReplies?: { kind: string; schema: JsonSchema }[];
    endpoints?: readonly EndpointSnapshot[];
    bodiless?: true;
  },
): RouteSnapshot {
  return {
    name,
    version: 1,
    audiences: ["host"],
    endpoints: opts.endpoints ?? [
      {
        method: "POST",
        path: `/v1/${name}`,
        listener: "host",
        direction: "client-to-hub",
      },
    ],
    ...(opts.bodiless ? { bodiless: true as const } : {}),
    ...(opts.req !== undefined
      ? { request: { kind: name, schema: opts.req } }
      : {}),
    replies: [
      ...(opts.rep !== undefined ? [{ kind: name, schema: opts.rep }] : []),
      ...(opts.extraReplies ?? []),
    ],
    deliveries: [],
  };
}

function obj(
  properties: Record<string, JsonSchema>,
  required: string[] = [],
  extra: Record<string, unknown> = {},
): JsonSchema {
  return {
    type: "object",
    additionalProperties: false,
    properties,
    required,
    ...extra,
  };
}

// --- W3: endpoints (path, method, mcpTool) and bodiless / new request body ---

test("W3: changed endpoint path, HTTP method, MCP tool name, or adding a body to a bodiless route fails", () => {
  const baseEndpoint: EndpointSnapshot = {
    method: "POST",
    path: "/v1/leave",
    listener: "host",
    direction: "client-to-hub",
  };
  const mcpEndpoint: EndpointSnapshot = {
    method: "POST",
    path: "/feed/work/list",
    listener: "feed",
    direction: "client-to-hub",
    mcpTool: "jig_work_list",
  };
  const before = makeSnap({
    "host.leave@v1": makeRoute("host.leave", {
      req: obj({}),
      rep: obj({}),
      endpoints: [baseEndpoint],
    }),
    "work.list@v1": makeRoute("work.list", {
      req: obj({}),
      rep: obj({}),
      endpoints: [mcpEndpoint],
    }),
    "health.check@v1": makeRoute("health.check", {
      rep: obj({ ok: { type: "boolean" } }, ["ok"]),
      bodiless: true,
      endpoints: [
        {
          method: "GET",
          path: "/feed/health",
          listener: "feed",
          direction: "client-to-hub",
        },
      ],
    }),
  });

  // 1. Renamed path
  const movedPath = makeSnap({
    ...before.routes,
    "host.leave@v1": makeRoute("host.leave", {
      req: obj({}),
      rep: obj({}),
      endpoints: [{ ...baseEndpoint, path: "/v1/goodbye" }],
    }),
  });
  expect(compareSnapshots(before, movedPath, []).length).toBe(1);

  // 2. Changed HTTP method
  const changedMethod = makeSnap({
    ...before.routes,
    "host.leave@v1": makeRoute("host.leave", {
      req: obj({}),
      rep: obj({}),
      endpoints: [{ ...baseEndpoint, method: "PUT" }],
    }),
  });
  expect(compareSnapshots(before, changedMethod, []).length).toBe(1);

  // 3. Renamed MCP tool
  const renamedTool = makeSnap({
    ...before.routes,
    "work.list@v1": makeRoute("work.list", {
      req: obj({}),
      rep: obj({}),
      endpoints: [{ ...mcpEndpoint, mcpTool: "jig_list_work" }],
    }),
  });
  expect(compareSnapshots(before, renamedTool, []).length).toBe(1);

  // 4. Bodiless route now demands a request body
  const addedBody = makeSnap({
    ...before.routes,
    "health.check@v1": makeRoute("health.check", {
      req: obj({ token: { type: "string" } }, ["token"]),
      rep: obj({ ok: { type: "boolean" } }, ["ok"]),
      endpoints: before.routes["health.check@v1"]?.endpoints ?? [],
    }),
  });
  const bodyFindings = compareSnapshots(before, addedBody, []);
  expect(bodyFindings.length).toBe(1);
  expect(bodyFindings[0]?.problem).toContain("previously had no request body");

  // 5. Changed endpoint listener (host -> feed)
  const movedListener = makeSnap({
    ...before.routes,
    "host.leave@v1": makeRoute("host.leave", {
      req: obj({}),
      rep: obj({}),
      endpoints: [{ ...baseEndpoint, listener: "feed" }],
    }),
  });
  expect(compareSnapshots(before, movedListener, []).length).toBe(1);

  // 6. Lost bodiless flag even without request schema
  const droppedBodiless = makeSnap({
    ...before.routes,
    "health.check@v1": makeRoute("health.check", {
      rep: obj({ ok: { type: "boolean" } }, ["ok"]),
      endpoints: before.routes["health.check@v1"]?.endpoints ?? [],
    }),
  });
  const bodilessFindings = compareSnapshots(before, droppedBodiless, []);
  expect(bodilessFindings.length).toBe(1);
  expect(bodilessFindings[0]?.problem).toContain("no longer accepts bodiless");
});

// --- W2: all five real reviewAssignment mutations (oneOf + sibling properties) ---

test("W2: all five mutations on live reviewAssignment fail in both directions", () => {
  const baseline = extractCurrentSnapshot({
    id: "hub-v0.500.0",
    kind: "release",
    commit: "a".repeat(40),
    releasedAt: "2027-01-01",
  });
  const baseDef = baseline.definitions[
    "effects.schema.json#/$defs/reviewAssignment"
  ] as Record<string, unknown>;
  expect(baseDef).toBeDefined();

  const mutate = (patch: (def: Record<string, unknown>) => void) => {
    const copy = structuredClone(baseline);
    const def = copy.definitions[
      "effects.schema.json#/$defs/reviewAssignment"
    ] as Record<string, unknown>;
    patch(def);
    return compareSnapshots(baseline, copy, []);
  };

  // 1. New required field in reviewAssignment (hits effect.reserve machine-to-hub)
  const f1 = mutate((def) => {
    (def.properties as Record<string, unknown>).extra = { type: "string" };
    (def.required as string[]).push("extra");
  });
  expect(
    f1.some(
      (f) => f.direction === "machine-to-hub" && f.path.endsWith(".extra"),
    ),
  ).toBe(true);

  // 2. total maximum narrowed 10000 -> 100 (hits effect.reserve machine-to-hub)
  const f2 = mutate((def) => {
    (
      (def.properties as Record<string, unknown>).total as Record<
        string,
        unknown
      >
    ).maximum = 100;
  });
  expect(
    f2.some(
      (f) => f.direction === "machine-to-hub" && f.path.endsWith(".total"),
    ),
  ).toBe(true);

  // 3. New undeclared optional field (hits host.held-state hub-to-machine)
  const f3 = mutate((def) => {
    (def.properties as Record<string, unknown>).extraOpt = { type: "string" };
  });
  expect(
    f3.some(
      (f) => f.direction === "hub-to-machine" && f.path.endsWith(".extraOpt"),
    ),
  ).toBe(true);

  // 4. orderId removed (hits host.held-state hub-to-machine)
  const f4 = mutate((def) => {
    delete (def.properties as Record<string, unknown>).orderId;
  });
  expect(
    f4.some(
      (f) => f.direction === "hub-to-machine" && f.path.endsWith(".orderId"),
    ),
  ).toBe(true);

  // 5. count maximum widened 200 -> 500 (hits host.held-state hub-to-machine)
  const f5 = mutate((def) => {
    (
      (def.properties as Record<string, unknown>).count as Record<
        string,
        unknown
      >
    ).maximum = 500;
  });
  expect(
    f5.some(
      (f) => f.direction === "hub-to-machine" && f.path.endsWith(".count"),
    ),
  ).toBe(true);
});

// --- W4: headers sent by client.ts or read by dispatch.ts cannot gate new fields ---

test("W4: header collector reads protocol, dispatch.ts, and client.ts and refuses reusing known headers", () => {
  // 1. Unit proof on synthetic tree that protocol, dispatch.ts, AND client.ts are each read.
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-compat-hdrs-"));
  try {
    mkdirSync(join(dir, "packages", "protocol", "src"), { recursive: true });
    mkdirSync(join(dir, "packages", "hub", "src", "server"), {
      recursive: true,
    });
    mkdirSync(join(dir, "packages", "harness", "src", "hub"), {
      recursive: true,
    });
    mkdirSync(join(dir, "packages", "dispatcher", "src"), { recursive: true });
    mkdirSync(join(dir, "packages", "integration", "src"), { recursive: true });
    writeFileSync(
      join(dir, "packages", "protocol", "src", "custom.ts"),
      'export const CUSTOM_HEADER = "x-jig-only-proto";\n',
    );
    writeFileSync(
      join(dir, "packages", "hub", "src", "server", "dispatch.ts"),
      'const d = headers.get("x-jig-only-dispatch");\n',
    );
    writeFileSync(
      join(dir, "packages", "harness", "src", "hub", "client.ts"),
      'const c = { "x-jig-only-client": "1" };\n',
    );
    const collected = collectKnownHeadersFromRoot(dir);
    expect(collected).toContain("x-jig-only-proto");
    expect(collected).toContain("x-jig-only-dispatch");
    expect(collected).toContain("x-jig-only-client");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 2. Real checkout collects headers sent by client.ts & read by dispatch.ts.
  const realHeaders = collectKnownHeadersFromRoot(REPO_ROOT);
  expect(realHeaders).toContain("x-jig-shown-occurrence");
  expect(realHeaders).toContain("x-jig-work-run-facts");

  // 3. Reusing a header already known to an older snapshot is refused.
  const before = makeSnap(
    {
      "viewer.hello@v1": makeRoute("viewer.hello", {
        rep: obj({ ok: { type: "boolean" } }, ["ok"]),
      }),
    },
    { headers: ["x-jig-work-run-facts", "x-jig-shown-occurrence"] },
  );
  const after = makeSnap(
    {
      "viewer.hello@v1": makeRoute("viewer.hello", {
        rep: obj({ ok: { type: "boolean" }, extra: { type: "string" } }, [
          "ok",
        ]),
      }),
    },
    { headers: ["x-jig-work-run-facts", "x-jig-shown-occurrence"] },
  );
  const badDecl: DeclaredAddition = {
    route: "viewer.hello",
    version: 1,
    message: "viewer.hello",
    path: "$.extra",
    change: "field",
    gate: { kind: "header", name: "x-jig-work-run-facts", value: "1" },
    reason: "Invalid attempt to reuse an old client header.",
  };
  const findings = compareSnapshots(before, after, [badDecl]);
  expect(findings.length).toBe(1);
  expect(findings[0]?.problem).toContain("already known by hub-v0.500.0");
});

// --- W5: calendar stability when storing a new release copy or when a release lapses ---

test("W5: check stays green when a new release copy replaces baseline or when a release lapses past 8 weeks", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-compat-calendar-"));
  try {
    const compatDir = join(dir, "compat");
    const releasesDir = join(compatDir, "releases");
    mkdirSync(releasesDir, { recursive: true });

    // Self-contained baseline (missing reviewLogins) and newer release (matching current).
    const currentSnap = extractCurrentSnapshot({
      id: "hub-v0.500.0",
      kind: "release",
      commit: "b".repeat(40),
      releasedAt: "2027-01-10",
    });
    const oldBaseline = structuredClone(currentSnap) as {
      id: string;
      kind: "baseline" | "release";
      releasedAt: string;
      gates: {
        headers: string[];
        capabilities: string[];
        versions: Record<string, number[]>;
      };
      definitions: Record<string, Record<string, unknown>>;
    } & ContractSnapshot;
    oldBaseline.id = "base-0";
    oldBaseline.kind = "baseline";
    oldBaseline.releasedAt = "2026-12-31";
    const replyDef =
      oldBaseline.definitions["viewer.schema.json#/$defs/viewerHelloReply"];
    const payloadDef =
      replyDef &&
      typeof replyDef.properties === "object" &&
      replyDef.properties !== null
        ? (replyDef.properties as Record<string, Record<string, unknown>>)
            .payload
        : undefined;
    if (
      payloadDef &&
      typeof payloadDef.properties === "object" &&
      payloadDef.properties !== null
    ) {
      delete (payloadDef.properties as Record<string, unknown>).reviewLogins;
    }
    oldBaseline.gates.headers = oldBaseline.gates.headers.filter(
      (h) => h !== "x-jig-review-logins",
    );

    writeFileSync(
      join(releasesDir, "baseline-base-0.json"),
      JSON.stringify(oldBaseline),
    );
    writeFileSync(
      join(compatDir, "declared-additions.json"),
      JSON.stringify({
        version: 1,
        additions: [
          {
            route: "viewer.hello",
            version: 1,
            message: "viewer.hello",
            path: "$.payload.reviewLogins",
            change: "field",
            gate: { kind: "header", name: "x-jig-review-logins", value: "1" },
            reason: "Gated by x-jig-review-logins: 1.",
          },
        ],
      }),
    );

    // Storing a release matching current replaces baseline -> stays green with a cleanup note.
    writeFileSync(
      join(releasesDir, "hub-v0.500.0.json"),
      JSON.stringify(currentSnap),
    );
    const afterRecord = checkHubCompatibility(REPO_ROOT, {
      compatDir,
      today: Temporal.PlainDate.from("2027-01-10"),
    });
    expect(afterRecord.failures).toEqual([]);
    expect(afterRecord.notes.some((n) => n.includes("reviewLogins"))).toBe(
      true,
    );

    // Two releases: older (without reviewLogins) lapses on day 57 (2027-03-08) -> stays green.
    const olderRel: ContractSnapshot = {
      ...oldBaseline,
      id: "hub-v0.499.0",
      kind: "release",
      releasedAt: "2027-01-10",
    };
    writeFileSync(
      join(releasesDir, "hub-v0.499.0.json"),
      JSON.stringify(olderRel),
    );
    const day56 = checkHubCompatibility(REPO_ROOT, {
      compatDir,
      today: Temporal.PlainDate.from("2027-03-07"),
    });
    expect(day56.failures).toEqual([]);
    const day57 = checkHubCompatibility(REPO_ROOT, {
      compatDir,
      today: Temporal.PlainDate.from("2027-03-08"),
    });
    expect(day57.failures).toEqual([]);
    expect(day57.notes.some((n) => n.includes("reviewLogins"))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- W6: every safeguard in the 13-fault matrix ---

test("W6: every safeguard (requiredness, pattern, bounds, uniqueItems, null, additionalProperties, types, unions, removed replies, unknown keywords) catches regressions", () => {
  const baseReq = obj(
    {
      optField: { type: "string" },
      pat: { type: "string", pattern: "^[a-z]+$" },
      items: { type: "array", items: { type: "string" } },
      kindVal: { type: "string" },
      alt: {
        oneOf: [
          {
            type: "object",
            properties: { kind: { const: "a" } },
            required: ["kind"],
          },
          {
            type: "object",
            properties: { kind: { const: "b" } },
            required: ["kind"],
          },
        ],
      },
      extra: { type: "object", additionalProperties: true, properties: {} },
      kw: { type: "integer", multipleOf: 2 },
    },
    ["pat"],
  );
  const baseRep = obj(
    {
      pat: { type: "string", pattern: "^[a-z]+$" },
      num: { type: "integer", minimum: 5, maximum: 10 },
      items: { type: "array", items: { type: "string" }, uniqueItems: true },
      nonNull: { type: "string" },
    },
    ["pat", "num", "items", "nonNull"],
  );
  const before = makeSnap({
    "work.run@v1": makeRoute("work.run", {
      req: baseReq,
      rep: baseRep,
      extraReplies: [{ kind: "work.alt", schema: obj({}) }],
    }),
  });

  const checkCase = (
    reqMut: JsonSchema,
    repMut: JsonSchema,
    extraReplies = [{ kind: "work.alt", schema: obj({}) }],
  ) =>
    compareSnapshots(
      before,
      makeSnap({
        "work.run@v1": makeRoute("work.run", {
          req: reqMut,
          rep: repMut,
          extraReplies,
        }),
      }),
      [],
    );

  // 1. Optional request field becomes required
  expect(
    checkCase(
      {
        ...(baseReq as Record<string, unknown>),
        required: ["pat", "optField"],
      },
      baseRep,
    ).length,
  ).toBeGreaterThan(0);

  // 2. Request pattern changed
  expect(
    checkCase(
      obj(
        {
          ...(baseReq as { properties: Record<string, JsonSchema> }).properties,
          pat: { type: "string", pattern: "^[0-9]+$" },
        },
        ["pat"],
      ),
      baseRep,
    ).length,
  ).toBeGreaterThan(0);

  // 3. Answer pattern removed
  expect(
    checkCase(
      baseReq,
      obj(
        {
          ...(baseRep as { properties: Record<string, JsonSchema> }).properties,
          pat: { type: "string" },
        },
        ["pat", "num", "items", "nonNull"],
      ),
    ).length,
  ).toBeGreaterThan(0);

  // 4. Wider upper limit in answer (10 -> 20)
  expect(
    checkCase(
      baseReq,
      obj(
        {
          ...(baseRep as { properties: Record<string, JsonSchema> }).properties,
          num: { type: "integer", minimum: 5, maximum: 20 },
        },
        ["pat", "num", "items", "nonNull"],
      ),
    ).length,
  ).toBeGreaterThan(0);

  // 5. Wider lower limit in answer (5 -> 1)
  expect(
    checkCase(
      baseReq,
      obj(
        {
          ...(baseRep as { properties: Record<string, JsonSchema> }).properties,
          num: { type: "integer", minimum: 1, maximum: 10 },
        },
        ["pat", "num", "items", "nonNull"],
      ),
    ).length,
  ).toBeGreaterThan(0);

  // 6. uniqueItems added in request & dropped in answer
  expect(
    checkCase(
      obj(
        {
          ...(baseReq as { properties: Record<string, JsonSchema> }).properties,
          items: {
            type: "array",
            items: { type: "string" },
            uniqueItems: true,
          },
        },
        ["pat"],
      ),
      baseRep,
    ).length,
  ).toBeGreaterThan(0);
  expect(
    checkCase(
      baseReq,
      obj(
        {
          ...(baseRep as { properties: Record<string, JsonSchema> }).properties,
          items: { type: "array", items: { type: "string" } },
        },
        ["pat", "num", "items", "nonNull"],
      ),
    ).length,
  ).toBeGreaterThan(0);

  // 7. Undeclared null added in answer
  expect(
    checkCase(
      baseReq,
      obj(
        {
          ...(baseRep as { properties: Record<string, JsonSchema> }).properties,
          nonNull: { type: ["string", "null"] },
        },
        ["pat", "num", "items", "nonNull"],
      ),
    ).length,
  ).toBeGreaterThan(0);

  // 8. Closed answer made open
  expect(
    checkCase(baseReq, {
      ...(baseRep as Record<string, unknown>),
      additionalProperties: true,
    }).length,
  ).toBeGreaterThan(0);

  // 9. Open request made closed
  expect(
    checkCase(
      obj(
        {
          ...(baseReq as { properties: Record<string, JsonSchema> }).properties,
          extra: {
            type: "object",
            additionalProperties: false,
            properties: {},
          },
        },
        ["pat"],
      ),
      baseRep,
    ).length,
  ).toBeGreaterThan(0);

  // 10. Changed type in request
  expect(
    checkCase(
      obj(
        {
          ...(baseReq as { properties: Record<string, JsonSchema> }).properties,
          kindVal: { type: "integer" },
        },
        ["pat"],
      ),
      baseRep,
    ).length,
  ).toBeGreaterThan(0);

  // 11. Removed request union alternative
  expect(
    checkCase(
      obj(
        {
          ...(baseReq as { properties: Record<string, JsonSchema> }).properties,
          alt: {
            oneOf: [
              {
                type: "object",
                properties: { kind: { const: "a" } },
                required: ["kind"],
              },
            ],
          },
        },
        ["pat"],
      ),
      baseRep,
    ).length,
  ).toBeGreaterThan(0);

  // 12. Removed hub message
  expect(checkCase(baseReq, baseRep, []).length).toBeGreaterThan(0);

  // 13. Unknown keyword changed (multipleOf 2 -> 4)
  expect(
    checkCase(
      obj(
        {
          ...(baseReq as { properties: Record<string, JsonSchema> }).properties,
          kw: { type: "integer", multipleOf: 4 },
        },
        ["pat"],
      ),
      baseRep,
    ).length,
  ).toBeGreaterThan(0);
});

// --- W7: exact UTF-16 min/max string bounds ---

test("W7: boundedString UTF-16 minLength 1 -> 2 in request and 2 -> 1 in answer are caught", () => {
  const before = makeSnap({
    "work.rounds@v1": makeRoute("work.rounds", {
      req: obj({
        workId: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          "x-jig-min-utf16": 1,
          "x-jig-max-utf16": 256,
        },
      }),
      rep: obj({
        label: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          "x-jig-min-utf16": 2,
          "x-jig-max-utf16": 128,
        },
      }),
    }),
  });
  const after = makeSnap({
    "work.rounds@v1": makeRoute("work.rounds", {
      req: obj({
        workId: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          "x-jig-min-utf16": 2,
          "x-jig-max-utf16": 256,
        },
      }),
      rep: obj({
        label: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          "x-jig-min-utf16": 1,
          "x-jig-max-utf16": 128,
        },
      }),
    }),
  });
  const findings = compareSnapshots(before, after, []);
  expect(
    findings.some(
      (f) => f.direction === "machine-to-hub" && f.path === "$.workId",
    ),
  ).toBe(true);
  expect(
    findings.some(
      (f) => f.direction === "hub-to-machine" && f.path === "$.label",
    ),
  ).toBe(true);
});

// --- V2: required names without local properties (e.g. oneOf required branches) ---

test("V2: adding required names via oneOf without properties in the branch fails in requests and dropping bare required fails in answers", () => {
  const reqBase = obj(
    {
      ownerLeaseId: { type: "string" },
      ownerGeneration: { type: "integer" },
    },
    [],
  );
  const reqWithOneOf: JsonSchema = {
    ...(reqBase as Record<string, unknown>),
    oneOf: [{ required: ["ownerLeaseId"] }, { required: ["ownerGeneration"] }],
  };
  const repWithOneOf: JsonSchema = {
    ...(reqBase as Record<string, unknown>),
    oneOf: [{ required: ["ownerLeaseId"] }, { required: ["ownerGeneration"] }],
  };
  const before = makeSnap({
    "work.claim@v1": makeRoute("work.claim", {
      req: reqBase,
      rep: repWithOneOf,
    }),
  });
  const after = makeSnap({
    "work.claim@v1": makeRoute("work.claim", {
      req: reqWithOneOf,
      rep: reqBase,
    }),
  });
  const findings = compareSnapshots(before, after, []);
  expect(findings.some((f) => f.direction === "machine-to-hub")).toBe(true);
  expect(findings.some((f) => f.direction === "hub-to-machine")).toBe(true);

  // P2: dropping a bare required name inside a kept oneOf answer branch fails on its own.
  const keptBefore = makeSnap({
    "work.claim@v1": makeRoute("work.claim", {
      rep: { oneOf: [{ required: ["k"] }] },
    }),
  });
  const keptAfter = makeSnap({
    "work.claim@v1": makeRoute("work.claim", {
      rep: { oneOf: [{}] },
    }),
  });
  const p2Findings = compareSnapshots(keptBefore, keptAfter, []);
  expect(
    p2Findings.some(
      (f) => f.direction === "hub-to-machine" && f.path === "$.k",
    ),
  ).toBe(true);

  // X1: widening a oneOf branch so two branches overlap fails (priority 0..4 | null + 0..9, or null in both).
  const prioBefore = makeSnap({
    "tracker.observed@v1": makeRoute("tracker.observed", {
      req: obj({
        priority: {
          oneOf: [
            { type: "integer", minimum: 0, maximum: 4 },
            { type: "null" },
          ],
        },
      }),
    }),
  });
  const prioOverlapBranch = makeSnap({
    "tracker.observed@v1": makeRoute("tracker.observed", {
      req: obj({
        priority: {
          oneOf: [
            { type: "integer", minimum: 0, maximum: 4 },
            { type: "null" },
            { type: "integer", minimum: 0, maximum: 9 },
          ],
        },
      }),
    }),
  });
  const prioNestedNull = makeSnap({
    "tracker.observed@v1": makeRoute("tracker.observed", {
      req: obj({
        priority: {
          oneOf: [
            {
              oneOf: [
                { type: "integer", minimum: 0, maximum: 4 },
                { type: "null" },
              ],
            },
            { type: "null" },
          ],
        },
      }),
    }),
  });
  expect(
    compareSnapshots(prioBefore, prioOverlapBranch, []).length,
  ).toBeGreaterThan(0);
  expect(
    compareSnapshots(prioBefore, prioNestedNull, []).length,
  ).toBeGreaterThan(0);
});

// --- V4: remaining planted-fault safeguards ---

test("V4: null via oneOf branch in answer, allOf changes, and damaged snapshot beside a valid one all fail", () => {
  // 1. Null added via oneOf branch in an answer (matches contract's nullable form).
  const beforeNull = makeSnap(
    {
      "work.granted@v1": makeRoute("work.granted", {
        rep: obj({ replayed: { type: "boolean" } }, ["replayed"]),
      }),
    },
    { capabilities: [] },
  );
  const afterNull = makeSnap(
    {
      "work.granted@v1": makeRoute("work.granted", {
        rep: obj(
          { replayed: { oneOf: [{ type: "boolean" }, { type: "null" }] } },
          ["replayed"],
        ),
      }),
    },
    { capabilities: ["nullable.replayed.v1"] },
  );
  const nullFindings = compareSnapshots(beforeNull, afterNull, []);
  expect(nullFindings.length).toBe(1);
  expect(nullFindings[0]?.path).toBe("$.replayed");
  // Passes once declared as value: null.
  expect(
    compareSnapshots(beforeNull, afterNull, [
      {
        route: "work.granted",
        version: 1,
        message: "work.granted",
        path: "$.replayed",
        change: "value",
        value: null,
        gate: { kind: "capability", name: "nullable.replayed.v1" },
        reason: "Gated by nullable.replayed.v1.",
      },
    ]),
  ).toEqual([]);

  // 2. allOf constraint change fails in both directions.
  const beforeAllOf = makeSnap({
    "work.allof@v1": makeRoute("work.allof", {
      req: { allOf: [obj({ a: { type: "string" } }, ["a"])] },
      rep: { allOf: [obj({ a: { type: "string" } }, ["a"])] },
    }),
  });
  const afterAllOf = makeSnap({
    "work.allof@v1": makeRoute("work.allof", {
      req: {
        allOf: [
          obj({ a: { type: "string" }, b: { type: "string" } }, ["a", "b"]),
        ],
      },
      rep: { allOf: [obj({ a: { type: "string" } }, [])] },
    }),
  });
  const allOfFindings = compareSnapshots(beforeAllOf, afterAllOf, []);
  expect(allOfFindings.some((f) => f.direction === "machine-to-hub")).toBe(
    true,
  );
  expect(allOfFindings.some((f) => f.direction === "hub-to-machine")).toBe(
    true,
  );

  // 3. A damaged stored copy beside a valid one is never silently skipped.
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-compat-damaged-"));
  try {
    writeFileSync(join(dir, "good.json"), JSON.stringify(beforeNull));
    writeFileSync(join(dir, "corrupt.json"), "{ not valid json");
    const loaded = loadSnapshots(dir);
    expect(loaded.snapshots.length).toBe(1);
    expect(loaded.errors.length).toBe(1);
    expect(loaded.errors[0]).toContain("corrupt.json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
