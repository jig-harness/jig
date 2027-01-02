import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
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
import { recordReleaseSnapshot } from "./record.ts";
import { extractCurrentSnapshot } from "./snapshot.ts";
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

test("declaration that matches no difference against any stored release fails as stale", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-compat-stale-decl-"));
  try {
    const compatDir = join(dir, "packages", "protocol", "compatibility");
    const releasesDir = join(compatDir, "releases");
    mkdirSync(releasesDir, { recursive: true });
    // Self-contained snapshot matching current contract -> any declaration matches nothing and fails.
    const snap = extractCurrentSnapshot({
      id: "hub-v0.500.0",
      kind: "release",
      commit: "a".repeat(40),
      releasedAt: "2027-01-01",
    });
    writeFileSync(join(releasesDir, "hub-v0.500.0.json"), JSON.stringify(snap));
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
              path: "$.payload.staleUnusedField",
              change: "field",
              gate: { kind: "header", name: "x-jig-review-logins", value: "1" },
              reason: "Matches nothing in any stored copy.",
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

test("nodes combining oneOf/anyOf with sibling keywords still compare properties, required, additionalProperties and dependentSchemas", () => {
  const baseNode: JsonSchema = {
    type: "object",
    additionalProperties: false,
    required: ["id", "offset"],
    properties: {
      id: { type: "string" },
      offset: { type: "integer", minimum: 0 },
    },
    dependentSchemas: {
      offset: { type: "object" },
    },
    oneOf: [
      { properties: { offset: { const: 0 } } },
      { properties: { offset: { type: "integer", minimum: 1 } } },
    ],
  };
  const makeCombined = (
    reqNode: JsonSchema,
    repNode: JsonSchema,
  ): ContractSnapshot => ({
    schemaVersion: 1,
    id: "v1",
    kind: "release",
    commit: "a".repeat(40),
    releasedAt: "2027-01-01",
    gates: { capabilities: [], headers: [], versions: { "work.assign": [1] } },
    definitions: {},
    routes: {
      "work.assign@v1": {
        name: "work.assign",
        version: 1,
        audiences: ["host"],
        endpoints: [
          {
            method: "POST",
            path: "/v1/work/assign",
            listener: "host",
            direction: "client-to-hub",
          },
        ],
        request: { kind: "work.assign", schema: reqNode },
        replies: [{ kind: "work.assign", schema: repNode }],
        deliveries: [],
      },
    },
  });
  const before = makeCombined(baseNode, baseNode);
  const brokenReq: JsonSchema = {
    ...baseNode,
    required: ["id", "offset", "extra"],
    properties: {
      ...(baseNode.properties as Record<string, JsonSchema>),
      extra: { type: "string" },
    },
    dependentSchemas: { offset: { type: "object", required: ["id"] } },
  };
  const brokenRep: JsonSchema = {
    ...baseNode,
    additionalProperties: true,
    required: ["offset"],
    properties: {
      offset: { type: "integer", minimum: 0 },
      undeclared: { type: "string" },
    },
  };
  const findings = compareSnapshots(
    before,
    makeCombined(brokenReq, brokenRep),
    [],
  );
  const reqPaths = findings
    .filter((f) => f.direction === "machine-to-hub")
    .map((f) => `${f.path}:${f.problem}`);
  const repPaths = findings
    .filter((f) => f.direction === "hub-to-machine")
    .map((f) => `${f.path}:${f.problem}`);
  expect(reqPaths.some((s) => s.includes("$.extra"))).toBe(true);
  expect(reqPaths.some((s) => s.includes("dependentSchemas"))).toBe(true);
  expect(repPaths.some((s) => s.includes("$.id"))).toBe(true);
  expect(repPaths.some((s) => s.includes("$.undeclared"))).toBe(true);
  expect(repPaths.some((s) => s.includes("additionalProperties"))).toBe(true);
});

test("extract-from-worktree fails loudly when BESIDE_ROUTES, TOKEN_ONLY_ROUTES, or required header modules are missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-compat-bad-wt-"));
  const runExtractor = () =>
    spawnSync(
      process.execPath,
      [
        join(import.meta.dir, "extract-from-worktree.ts"),
        "--worktree",
        dir,
        "--id",
        "bad",
        "--kind",
        "release",
        "--commit",
        "a".repeat(40),
        "--date",
        "2027-01-02",
      ],
      { encoding: "utf8", timeout: 15_000 },
    );
  try {
    mkdirSync(join(dir, "packages", "protocol", "src", "contract"), {
      recursive: true,
    });
    writeFileSync(
      join(dir, "packages", "protocol", "src", "contract", "index.ts"),
      "export const DOCUMENTS = []; export const registry = { operations: [] };\n",
    );
    writeFileSync(
      join(dir, "packages", "protocol", "src", "token-calls.ts"),
      "export const NOT_ROUTES = {};\n",
    );
    writeFileSync(
      join(dir, "packages", "protocol", "src", "host-beside-routes.ts"),
      "export const HOST_BESIDE_ROUTES = []; export const HOST_HELLO_V2_SPEC = { installedSchema: () => ({}), rolloutSchema: () => ({}) };\n",
    );
    // 1. Missing opt-in.ts / entry.ts fails loudly.
    const noOptIn = runExtractor();
    expect(noOptIn.status).not.toBe(0);
    expect(noOptIn.stderr).toContain("opt-in.ts");

    // 2. With opt-in.ts present, missing hub/client header sources fail loudly.
    writeFileSync(
      join(dir, "packages", "protocol", "src", "contract", "opt-in.ts"),
      "export const SIGN_IN_CAPABILITIES = [];\n",
    );
    const noHeaders = runExtractor();
    expect(noHeaders.status).not.toBe(0);
    expect(noHeaders.stderr).toContain("missing required header source file");

    // 3. With hub/client header sources present, missing BESIDE_ROUTES fails loudly.
    mkdirSync(join(dir, "packages", "hub", "src", "server"), {
      recursive: true,
    });
    mkdirSync(join(dir, "packages", "harness", "src", "hub"), {
      recursive: true,
    });
    mkdirSync(join(dir, "packages", "dispatcher", "src"), {
      recursive: true,
    });
    mkdirSync(join(dir, "packages", "integration", "src"), {
      recursive: true,
    });
    writeFileSync(
      join(dir, "packages", "hub", "src", "server", "dispatch.ts"),
      'export const H_HEADER = "x-jig-test";\n',
    );
    writeFileSync(
      join(dir, "packages", "harness", "src", "hub", "client.ts"),
      'export const C_HEADER = "x-jig-test";\n',
    );
    const noBeside = runExtractor();
    expect(noBeside.status).not.toBe(0);
    expect(noBeside.stderr).toContain("missing required export BESIDE_ROUTES");

    // 4. With BESIDE_ROUTES present, missing TOKEN_ONLY_ROUTES fails loudly.
    writeFileSync(
      join(dir, "packages", "protocol", "src", "token-calls.ts"),
      "export const BESIDE_ROUTES = {};\n",
    );
    const noTokenOnly = runExtractor();
    expect(noTokenOnly.status).not.toBe(0);
    expect(noTokenOnly.stderr).toContain(
      "missing required export TOKEN_ONLY_ROUTES",
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("recordReleaseSnapshot refuses a dirty working tree when --commit is omitted and rejects option-like --commit values", () => {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-compat-dirty-"));
  const outDir = join(dir, "out");
  try {
    spawnSync("git", ["init", "-q"], { cwd: dir });
    spawnSync("git", ["config", "user.email", "test@example.com"], {
      cwd: dir,
    });
    spawnSync("git", ["config", "user.name", "Test"], { cwd: dir });
    writeFileSync(join(dir, "file.txt"), "clean\n");
    spawnSync("git", ["add", "file.txt"], { cwd: dir });
    spawnSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
    writeFileSync(join(dir, "file.txt"), "dirty\n");

    expect(() =>
      recordReleaseSnapshot(dir, {
        id: "hub-v0.500.0",
        releasedAt: "2027-01-02",
        outDir,
      }),
    ).toThrow(/uncommitted|dirty/i);

    expect(() =>
      recordReleaseSnapshot(dir, {
        id: "hub-v0.500.0",
        releasedAt: "2027-01-02",
        commit: "--exec=id",
        outDir,
      }),
    ).toThrow(/invalid git revision/i);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("packages/hub dispatch imports REVIEW_LOGINS_HEADER instead of hardcoding the literal", () => {
  const dispatch = readFileSync(
    join(REPO_ROOT, "packages", "hub", "src", "server", "dispatch.ts"),
    "utf8",
  );
  expect(dispatch).toContain("REVIEW_LOGINS_HEADER");
  expect(dispatch).not.toContain('"x-jig-review-logins"');
});

test("GLOSSARY.md defines declared addition, gated addition, and release copy", () => {
  const glossary = readFileSync(join(REPO_ROOT, "GLOSSARY.md"), "utf8");
  expect(glossary).toContain("**Declared addition**");
  expect(glossary).toContain("**Gated addition**");
  expect(glossary).toContain("**Release copy**");
});

test("V4: viewer rights do not count as sign-in capabilities and declaration message kind is verified", () => {
  const current = extractCurrentSnapshot({
    id: "current",
    kind: "release",
    commit: "a".repeat(40),
    releasedAt: "2027-01-02",
  });
  // Hub-granted viewer rights like "work.read" are NOT sign-in capabilities.
  const viewerRight = parseDeclarations(
    {
      version: 1,
      additions: [
        {
          route: "viewer.hello",
          version: 1,
          message: "viewer.hello",
          path: "$.payload.extra",
          change: "field",
          gate: { kind: "capability", name: "work.read" },
          reason: "Viewer right is not a sign-in capability.",
        },
      ],
    },
    current,
  );
  expect(
    viewerRight.errors.some((e) => e.includes('capability "work.read"')),
  ).toBe(true);

  // Unknown hub message kind on a real route is refused.
  const badMessage = parseDeclarations(
    {
      version: 1,
      additions: [
        {
          route: "viewer.hello",
          version: 1,
          message: "viewer.nonexistent",
          path: "$.payload.extra",
          change: "field",
          gate: { kind: "header", name: "x-jig-review-logins", value: "1" },
          reason: "Wrong message kind.",
        },
      ],
    },
    current,
  );
  expect(
    badMessage.errors.some((e) => e.includes('kind "viewer.nonexistent"')),
  ).toBe(true);
});

test("oneOf identity preserves annotation-named wire properties and disjointness respects patternProperties", () => {
  const emptyGates: ContractSnapshot["gates"] = {
    headers: [],
    capabilities: [],
    versions: {},
  };
  const reqRoute = (payload: JsonSchema): RouteSnapshot => ({
    ...routeOf("work.check", {}),
    request: { kind: "work.check", schema: payload },
  });

  // 1. Wire field named "description" widened in branch 1 -> overlaps branch 2.
  const descBefore = snap(
    {
      "work.check@v1": reqRoute({
        oneOf: [
          {
            type: "object",
            properties: { description: { const: "a" } },
            required: ["description"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: { description: { const: "b" } },
            required: ["description"],
            additionalProperties: false,
          },
        ],
      }),
    },
    emptyGates,
  );
  const descAfter = snap(
    {
      "work.check@v1": reqRoute({
        oneOf: [
          {
            type: "object",
            properties: { description: { enum: ["a", "b"] } },
            required: ["description"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: { description: { const: "b" } },
            required: ["description"],
            additionalProperties: false,
          },
        ],
      }),
    },
    emptyGates,
  );
  const descFindings = compareSnapshots(descBefore, descAfter, []);
  expect(descFindings.some((f) => f.problem.includes("overlap"))).toBe(true);

  // 2. Branch with patternProperties + additionalProperties: false can accept
  // another branch's required key ("y"), so widening x causes real overlap.
  const patBefore = snap(
    {
      "work.check@v1": reqRoute({
        oneOf: [
          {
            type: "object",
            properties: { x: { const: "a" } },
            patternProperties: { "^y$": {} },
            required: ["x"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: { x: { const: "b" }, y: { type: "string" } },
            required: ["x", "y"],
            additionalProperties: false,
          },
        ],
      }),
    },
    emptyGates,
  );
  const patAfter = snap(
    {
      "work.check@v1": reqRoute({
        oneOf: [
          {
            type: "object",
            properties: { x: { enum: ["a", "b"] } },
            patternProperties: { "^y$": {} },
            required: ["x"],
            additionalProperties: false,
          },
          {
            type: "object",
            properties: { x: { const: "b" }, y: { type: "string" } },
            required: ["x", "y"],
            additionalProperties: false,
          },
        ],
      }),
    },
    emptyGates,
  );
  const patFindings = compareSnapshots(patBefore, patAfter, []);
  expect(patFindings.some((f) => f.problem.includes("overlap"))).toBe(true);

  // 3. Control: adding a pure schema annotation (description string on schema
  // itself) on an unchanged oneOf branch does not trigger a false overlap failure.
  const annotated = snap(
    {
      "work.check@v1": reqRoute({
        oneOf: [
          {
            description: "First branch",
            type: "object",
            properties: { description: { const: "a" } },
            required: ["description"],
            additionalProperties: false,
          },
          {
            description: "Second branch",
            type: "object",
            properties: { description: { const: "b" } },
            required: ["description"],
            additionalProperties: false,
          },
        ],
      }),
    },
    emptyGates,
  );
  expect(compareSnapshots(descBefore, annotated, [])).toEqual([]);
});

test("Y1: a declared optional field in a closed-key or numeric-range oneOf answer branch passes", () => {
  const closedBefore = snap(
    {
      "work.held@v1": {
        ...routeOf("work.held", {}),
        replies: [
          {
            kind: "work.held",
            schema: {
              oneOf: [
                {
                  type: "object",
                  properties: { reservationId: { type: "string" } },
                  required: ["reservationId"],
                  additionalProperties: false,
                },
                {
                  type: "object",
                  properties: { idempotencyKey: { type: "string" } },
                  required: ["idempotencyKey"],
                  additionalProperties: false,
                },
              ],
            },
          },
        ],
      },
    },
    { headers: [], capabilities: [], versions: {} },
  );
  const closedAfter = snap(
    {
      "work.held@v1": {
        ...routeOf("work.held", {}),
        replies: [
          {
            kind: "work.held",
            schema: {
              oneOf: [
                {
                  type: "object",
                  properties: {
                    reservationId: { type: "string" },
                    metered: { type: "boolean" },
                  },
                  required: ["reservationId"],
                  additionalProperties: false,
                },
                {
                  type: "object",
                  properties: { idempotencyKey: { type: "string" } },
                  required: ["idempotencyKey"],
                  additionalProperties: false,
                },
              ],
            },
          },
        ],
      },
    },
    { headers: ["x-jig-metered"], capabilities: [], versions: {} },
  );
  const closedDecl: DeclaredAddition = {
    route: "work.held",
    version: 1,
    message: "work.held",
    path: "$.metered",
    change: "field",
    gate: { kind: "header", name: "x-jig-metered", value: "1" },
    reason: "Gated by x-jig-metered: 1.",
  };
  expect(compareSnapshots(closedBefore, closedAfter, [closedDecl])).toEqual([]);

  const numericBefore = snap(
    {
      "work.range@v1": {
        ...routeOf("work.range", {}),
        replies: [
          {
            kind: "work.range",
            schema: {
              oneOf: [
                {
                  type: "object",
                  properties: { offset: { const: 0 } },
                  required: ["offset"],
                  additionalProperties: false,
                },
                {
                  type: "object",
                  properties: { offset: { type: "integer", minimum: 1 } },
                  required: ["offset"],
                  additionalProperties: false,
                },
              ],
            },
          },
        ],
      },
    },
    { headers: [], capabilities: [], versions: {} },
  );
  const numericAfter = snap(
    {
      "work.range@v1": {
        ...routeOf("work.range", {}),
        replies: [
          {
            kind: "work.range",
            schema: {
              oneOf: [
                {
                  type: "object",
                  properties: {
                    offset: { const: 0 },
                    note: { type: "string" },
                  },
                  required: ["offset"],
                  additionalProperties: false,
                },
                {
                  type: "object",
                  properties: { offset: { type: "integer", minimum: 1 } },
                  required: ["offset"],
                  additionalProperties: false,
                },
              ],
            },
          },
        ],
      },
    },
    { headers: ["x-jig-range-note"], capabilities: [], versions: {} },
  );
  const numericDecl: DeclaredAddition = {
    route: "work.range",
    version: 1,
    message: "work.range",
    path: "$[offset=0].note",
    change: "field",
    gate: { kind: "header", name: "x-jig-range-note", value: "1" },
    reason: "Gated by x-jig-range-note: 1.",
  };
  expect(compareSnapshots(numericBefore, numericAfter, [numericDecl])).toEqual(
    [],
  );
});
