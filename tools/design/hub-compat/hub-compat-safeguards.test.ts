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
import { recordReleaseSnapshot } from "./record.ts";
import { extractCurrentSnapshot } from "./snapshot.ts";
import type {
  ContractSnapshot,
  DeclaredAddition,
  EndpointSnapshot,
  JsonSchema,
  RouteSnapshot,
} from "./types.ts";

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
});

// --- W2: all five real reviewAssignment mutations (oneOf + sibling properties) ---

test("W2: all five mutations on baseline reviewAssignment fail in both directions", () => {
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

// --- W4: headers already sent by old jig hub or read by old hub cannot gate new fields ---

test("W4: baseline 5f77882da9 includes headers sent by old client.ts and read by old dispatch.ts", () => {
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
  expect(baseline.gates.headers).toContain("x-jig-shown-occurrence");
  expect(baseline.gates.headers).toContain("x-jig-work-run-facts");
  expect(baseline.gates.headers).not.toContain("x-jig-review-logins");

  // Declaring a new field with x-jig-work-run-facts against 5f77882da9 must FAIL.
  const current = extractCurrentSnapshot({
    id: "current",
    kind: "release",
    commit: "b".repeat(40),
    releasedAt: "2027-01-02",
  });
  const badDecl: DeclaredAddition = {
    route: "viewer.hello",
    version: 1,
    message: "viewer.hello",
    path: "$.payload.reviewLogins",
    change: "field",
    gate: { kind: "header", name: "x-jig-work-run-facts", value: "1" },
    reason: "Invalid attempt to reuse an old client header.",
  };
  const findings = compareSnapshots(baseline, current, [badDecl]);
  expect(findings.length).toBe(1);
  expect(findings[0]?.problem).toContain("already known by 5f77882da9");
});

// --- W5: calendar stability when storing a new release copy or when a release lapses ---

test("W5: check stays green when a new release copy replaces baseline or when a release lapses past 8 weeks", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-compat-calendar-"));
  try {
    const compatDir = join(dir, "compat");
    const releasesDir = join(compatDir, "releases");
    mkdirSync(releasesDir, { recursive: true });
    const repoCompat = join(REPO_ROOT, "packages", "protocol", "compatibility");
    const baselineBytes = readFileSync(
      join(repoCompat, "releases", "baseline-5f77882da9.json"),
      "utf8",
    );
    writeFileSync(join(releasesDir, "baseline-5f77882da9.json"), baselineBytes);
    writeFileSync(
      join(compatDir, "declared-additions.json"),
      readFileSync(join(repoCompat, "declared-additions.json"), "utf8"),
    );

    // Store a release copy from HEAD (which includes reviewLogins, replacing baseline).
    recordReleaseSnapshot(REPO_ROOT, {
      id: "hub-v0.500.0",
      kind: "release",
      releasedAt: "2027-01-10",
      commit: "HEAD",
      outDir: releasesDir,
    });
    const afterRecord = checkHubCompatibility(REPO_ROOT, {
      compatDir,
      today: Temporal.PlainDate.from("2027-01-10"),
    });
    expect(afterRecord.failures).toEqual([]);
    expect(afterRecord.notes.length).toBe(1);
    expect(afterRecord.notes[0]).toContain("reviewLogins");

    // Simulate two releases: older (without reviewLogins) lapses on day 57 (2027-03-08).
    const olderRel: ContractSnapshot = {
      ...(JSON.parse(baselineBytes) as ContractSnapshot),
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
    expect(day57.notes.length).toBe(1);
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
