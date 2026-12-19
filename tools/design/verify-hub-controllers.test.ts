import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expectSpawnExit } from "../../lib/test-helpers/expect-spawn-exit.ts";
import type { Codec } from "./hub-controllers/codec.ts";
import { generatorInputDigest } from "./hub-controllers/codec.ts";
import { failureCatalog, refusalIssues } from "./hub-controllers/failures.ts";
import {
  buildSkeleton,
  type Rig,
  writeWire,
} from "./hub-controllers/exercise.ts";
import { fixtureFor, sampleOf } from "./hub-controllers/fixtures.ts";
import { readInventory } from "./hub-controllers/inventory.ts";
import { isolationIssues } from "./hub-controllers/isolation.ts";
import {
  capabilityIssues,
  exerciseAbsent,
} from "./hub-controllers/refusals.ts";
import {
  fixtureHandler,
  productionHandler,
  type Skeleton,
} from "./hub-controllers/skeleton.ts";
import {
  hubEndpoints,
  methodAndPath,
  readSignatures,
  type Signature,
} from "./hub-controllers/signatures.ts";
import { caseSubject } from "./hub-controllers/subject.ts";
import { Tally } from "./hub-controllers/tally.ts";
import { buildRig, verifyHubControllers } from "./verify-hub-controllers.ts";

const ROOT = resolve(import.meta.dir, "..", "..");
const SCRIPT = join(ROOT, "tools/design/verify-hub-controllers.ts");
const COVERAGE = "design/hub-controllers/coverage.md";
const LISTENERS = new Set(["webhooks", "host", "feed", "auth"]);
const HTTP_ROUTE = /^(?:GET|POST|PUT|PATCH|DELETE) \//u;
const temps: string[] = [];

type Raw = Record<string, unknown>;

/**
 * Every cutover Hub endpoint as the engine names it, read straight from the
 * registry rather than through the controller modules under test.
 */
function registryHubUnits(): string[] {
  const registry = JSON.parse(
    readFileSync(
      join(ROOT, "design/hub-protocol/schemas/registry.json"),
      "utf8",
    ),
  ) as Raw;
  const operations = Array.isArray(registry.operations)
    ? (registry.operations as Raw[])
    : [];
  const units: string[] = [];
  const endpointText = (b: Raw): string =>
    `${String(b.audience)} ${String(b.direction)} ${String(b.route)}${
      typeof b.mcpTool === "string" ? ` (tool ${b.mcpTool})` : ""
    }`;
  for (const op of operations) {
    if (String(op.scope) !== "cutover") continue;
    const opId = String(op.opId);
    const entries: [Raw, string][] = [[op, opId]];
    const subs = Array.isArray(op.subOperations)
      ? (op.subOperations as Raw[])
      : [];
    for (const sub of subs) {
      const route = String(sub.route);
      const name =
        sub.requestKind === undefined
          ? route
          : `${String(sub.requestKind)} @ ${route}`;
      entries.push([sub, `${opId} ${name}`]);
    }
    for (const [entry, label] of entries) {
      const bindings = Array.isArray(entry.bindings)
        ? (entry.bindings as Raw[])
        : [entry];
      for (const b of bindings) {
        const listener = String(b.audience);
        if (!LISTENERS.has(listener) || !HTTP_ROUTE.test(String(b.route)))
          continue;
        units.push(`${label} at ${endpointText(b)}`);
      }
    }
  }
  return units.sort();
}

afterEach(() => {
  for (const dir of temps.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

/** A copy of the design inputs the check reads, to change without touching the tree. */
function copyRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "jig-hub-controllers-"));
  temps.push(dir);
  for (const path of [
    "design/hub-controllers",
    "design/hub-protocol",
    "design/hub-storage/operations.md",
    "design/hub-contract-cases",
  ]) {
    mkdirSync(join(dir, path, ".."), { recursive: true });
    cpSync(join(ROOT, path), join(dir, path), { recursive: true });
  }
  return dir;
}

/** The map's lines, changed by `edit`, in a copy of the tree. */
function changedMap(edit: (lines: string[]) => string[]): string {
  const dir = copyRoot();
  const path = join(dir, COVERAGE);
  writeFileSync(path, edit(readFileSync(path, "utf8").split("\n")).join("\n"));
  return dir;
}

const rowStart = (id: string) => `| \`${id}\` |`;

/** One row's cells (ID first) changed by `edit`. */
function changedRow(id: string, edit: (cells: string[]) => string[]): string {
  return changedMap((lines) =>
    lines.map((line) =>
      line.startsWith(rowStart(id))
        ? `| ${edit(
            line
              .split("|")
              .slice(1, -1)
              .map((c) => c.trim()),
          ).join(" | ")} |`
        : line,
    ),
  );
}

const withCell = (index: number, value: string) => (cells: string[]) =>
  cells.map((c, i) => (i === index ? value : c));

const issuesOf = (dir: string) => readInventory(dir).issues;

describe("the coverage map", () => {
  test("joins cleanly to the registry, catalog, storage map, matrix, cases and Lean model", () => {
    expect(issuesOf(ROOT)).toEqual([]);
  });

  test("names an omitted row", () => {
    const dir = changedMap((lines) =>
      lines.filter((l) => !l.startsWith(rowStart("OP-HOST-04"))),
    );
    expect(issuesOf(dir)).toEqual([
      "OP-HOST-04: missing from the map (omission)",
    ]);
  });

  test("names an extra row and a duplicate row", () => {
    const extra = changedMap((lines) => {
      const at = lines.findIndex((l) => l.startsWith(rowStart("OP-HOST-04")));
      return lines.flatMap((l, i) =>
        i === at
          ? [
              l,
              l
                .replace("OP-HOST-04", "OP-HOST-99")
                .replace("work.claim", "no.such"),
            ]
          : [l],
      );
    });
    expect(issuesOf(extra)).toEqual([
      "OP-HOST-99 no.such: row names no registry signature (extra row)",
    ]);
    const twice = changedMap((lines) =>
      lines.flatMap((l) =>
        l.startsWith(rowStart("OP-HOST-04")) ? [l, l] : [l],
      ),
    );
    expect(issuesOf(twice)).toEqual(["OP-HOST-04 work.claim: duplicate row"]);
  });

  test("names a wrong listener, direction, route and tool", () => {
    const claim = "`host client-to-hub POST /v1/work/claim`";
    const at = (endpoint: string) =>
      issuesOf(changedRow("OP-HOST-04", withCell(5, endpoint)));
    expect(at("`feed client-to-hub POST /v1/work/claim`")).toEqual([
      "OP-HOST-04: wrong listener: the registry serves host client-to-hub POST /v1/work/claim, the map says feed",
    ]);
    expect(at("`host hub-to-client POST /v1/work/claim`")).toEqual([
      "OP-HOST-04: wrong direction: the registry serves host client-to-hub POST /v1/work/claim, the map says hub-to-client",
    ]);
    expect(at("`host client-to-hub POST /v1/work/start`")).toEqual([
      "OP-HOST-04: endpoint missing: host client-to-hub POST /v1/work/claim",
      "OP-HOST-04: endpoint the registry does not give: host client-to-hub POST /v1/work/start",
    ]);
    expect(at(`${claim} \`host client-to-hub POST /v1/other\``)).toEqual([
      "OP-HOST-04: endpoint the registry does not give: host client-to-hub POST /v1/other",
    ]);
    expect(
      issuesOf(
        changedRow("OP-VIEW-02", (cells) =>
          withCell(
            5,
            (cells[5] ?? "").replace("(tool hub_snapshot)", "(tool hub_other)"),
          )(cells),
        ),
      ),
    ).toEqual([
      "OP-VIEW-02: endpoint missing: feed client-to-hub POST /mcp (tool hub_snapshot)",
      "OP-VIEW-02: endpoint the registry does not give: feed client-to-hub POST /mcp (tool hub_other)",
    ]);
  });

  test("names a wrong version, boundary, status, owner and storage class", () => {
    const one = (index: number, value: string) =>
      issuesOf(changedRow("OP-HOST-04", withCell(index, value)));
    expect(one(2, "2")).toEqual([
      "OP-HOST-04: wrong version: expected 1, the map says 2",
    ]);
    expect(one(3, "outbound")).toEqual([
      "OP-HOST-04: wrong boundary: expected hub, the map says outbound",
    ]);
    expect(one(4, "deferred")).toEqual([
      "OP-HOST-04: wrong status: expected cutover, the map says deferred",
    ]);
    expect(one(6, "harness")).toEqual([
      "OP-HOST-04: wrong owner: expected hub, the map says harness",
    ]);
    expect(one(8, "R")).toEqual([
      "OP-HOST-04: wrong storage class: expected K, the map says R",
    ]);
  });

  test("names an unknown batch and a cutover row without one", () => {
    expect(issuesOf(changedRow("OP-HOST-04", withCell(7, "Z9")))).toContain(
      "OP-HOST-04: unknown batch Z9",
    );
    expect(issuesOf(changedRow("OP-HOST-04", withCell(7, "none")))).toContain(
      "OP-HOST-04: a cutover hub row needs a batch",
    );
    expect(issuesOf(changedRow("OP-HOST-18", withCell(7, "M2")))).toContain(
      "OP-HOST-18: a retired row has no batch, the map says M2",
    );
  });

  test("names a case, proof or replay that is claimed but does not exist", () => {
    expect(
      issuesOf(changedRow("OP-ID-02", withCell(9, "`claim-phantom`"))),
    ).toEqual(["OP-ID-02: claims case claim-phantom, which does not exist"]);
    expect(
      issuesOf(changedRow("OP-ID-02", withCell(10, "lean: hub-admission"))),
    ).toEqual([
      'OP-ID-02: claims proof "lean: hub-admission", but the Lean model does not cover OP-ID-02',
    ]);
    expect(issuesOf(changedRow("OP-ID-02", withCell(11, "replayed")))).toEqual([
      'OP-ID-02: claims replay "replayed", but no replay evidence exists',
    ]);
  });

  test("names evidence that exists but is not claimed", () => {
    const cases = issuesOf(changedRow("OP-HOST-04", withCell(9, "owed")));
    expect(cases).toContain(
      "OP-HOST-04: case claim-granted exists, but the row does not claim it",
    );
    expect(issuesOf(changedRow("OP-HOST-04", withCell(10, "owed")))).toEqual([
      'OP-HOST-04: proof "lean: hub-admission" exists, but the row does not claim it',
    ]);
  });
});

const registryPath = (dir: string) =>
  join(dir, "design/hub-protocol/schemas/registry.json");

/** A copy of the design inputs whose registry `edit` changes. */
function changedRegistry(
  edit: (registry: { operations: Raw[] }) => void,
): string {
  const dir = copyRoot();
  const path = registryPath(dir);
  const registry = JSON.parse(readFileSync(path, "utf8")) as {
    operations: Raw[];
  };
  edit(registry);
  writeFileSync(path, `${JSON.stringify(registry, null, 2)}\n`);
  return dir;
}

function registryOperation(registry: { operations: Raw[] }, opId: string): Raw {
  const found = registry.operations.find((op) => op.opId === opId);
  if (!found) throw new Error(`no ${opId} in the registry`);
  return found;
}

describe("the registry and case joins", () => {
  test("rejects a version type or scope the registry does not support before building a signature", () => {
    const stringVersion = changedRegistry((r) => {
      registryOperation(r, "OP-HOST-04").version = "1";
    });
    expect(readSignatures(stringVersion)).toEqual({
      signatures: expect.not.arrayContaining([
        expect.objectContaining({ opId: "OP-HOST-04" }),
      ]),
      issues: ["OP-HOST-04: version must be an integer"],
    });
    const badScope = changedRegistry((r) => {
      registryOperation(r, "OP-HOST-04").scope = "everywhere";
    });
    expect(readSignatures(badScope).issues).toEqual([
      "OP-HOST-04: scope everywhere must be cutover or later",
    ]);
    expect(
      readSignatures(badScope).signatures.some((s) => s.opId === "OP-HOST-04"),
    ).toBe(false);
    expect(() => caseSubject(badScope)).toThrow(
      "OP-HOST-04: scope everywhere must be cutover or later",
    );
  });

  test("credits a case only when its audience and route agree with the registry signature", () => {
    const dir = copyRoot();
    const path = join(dir, "design/hub-contract-cases/cases/host-claim.json");
    const file = JSON.parse(readFileSync(path, "utf8")) as {
      cases: Raw[];
    };
    const caseOf = (id: string): Raw => {
      const found = file.cases.find((c) => c.id === id);
      if (!found) throw new Error(`no case ${id}`);
      return found;
    };
    const wrongAudience = caseOf("claim-granted");
    (wrongAudience.operation as Raw).audience = "feed";
    writeFileSync(path, `${JSON.stringify(file, null, 2)}\n`);
    expect(issuesOf(dir)).toContain(
      "claim-granted: OP-HOST-04 work.claim: no registry signature matches",
    );

    const dirRoute = copyRoot();
    const routePath = join(
      dirRoute,
      "design/hub-contract-cases/cases/host-claim.json",
    );
    const routeFile = JSON.parse(readFileSync(routePath, "utf8")) as {
      cases: Raw[];
    };
    const wrongRoute = routeFile.cases.find((c) => c.id === "claim-granted");
    if (!wrongRoute) throw new Error("no claim-granted case");
    (wrongRoute.request as Raw).route = "POST /v1/other";
    writeFileSync(routePath, `${JSON.stringify(routeFile, null, 2)}\n`);
    expect(issuesOf(dirRoute)).toContain(
      "claim-granted: OP-HOST-04 work.claim: no registry signature matches",
    );
  });
});

describe("the skeleton", () => {
  let rig: Rig;
  let claim: Signature;
  beforeAll(async () => {
    const tally = new Tally();
    rig = (await buildRig(
      { root: ROOT },
      readInventory(ROOT),
      tally,
      {},
    )) as Rig;
    expect(tally.failures).toEqual([]);
    claim = signature("OP-HOST-04");
  });

  const signature = (opId: string): Signature => {
    const found = rig.signatures.find(
      (s) => s.opId === opId && !s.suboperation,
    );
    if (!found) throw new Error(`no signature ${opId}`);
    return found;
  };

  const send = (skeleton: Skeleton, s: Signature) => {
    const prepared = writeWire(rig, s, hubEndpoints(s)[0] as never);
    if (typeof prepared === "string") throw new Error(prepared);
    return skeleton.handle(prepared.wire);
  };

  test("answers a fixture's reply in test mode and a not-found in production mode", () => {
    const test = buildSkeleton(rig, "test");
    expect(test.mount(claim.key, fixtureFor(claim, rig.samples))).toEqual({
      status: "mounted",
    });
    expect(send(test, claim).status).toBe(200);
    expect(test.advertised()).toEqual(["OP-HOST-04"]);
    const production = buildSkeleton(rig, "production");
    expect(production.mount(claim.key, fixtureFor(claim, rig.samples))).toEqual(
      {
        status: "skipped",
        reason:
          "OP-HOST-04: a fixture handler is not mounted in production mode",
      },
    );
    const refused = send(production, claim);
    expect(refused.status).toBe(404);
    expect(refused.body).toContain('"code":"not-found"');
    expect(production.advertised()).toEqual([]);
  });

  test("mounts a production handler in production mode, and a fixture dressed as one is still skipped", () => {
    const production = buildSkeleton(rig, "production");
    const reply = sampleOf(rig.samples, claim.replySchemaRef);
    expect(
      production.mount(
        claim.key,
        productionHandler(() => ({ status: 200, reply })),
      ),
    ).toEqual({
      status: "mounted",
    });
    expect(send(production, claim).status).toBe(200);
    const fixture = fixtureFor(claim, rig.samples);
    const dressed = Object.freeze({
      ...fixture,
      origin: "production" as const,
    });
    const other = buildSkeleton(rig, "production");
    expect(other.mount(claim.key, dressed).status).toBe("skipped");
    expect(send(other, claim).status).toBe(404);
  });

  test("refuses a fixture's answer handed on as a production handler", () => {
    const fixture = fixtureFor(claim, rig.samples);
    expect(() => productionHandler(fixture.answer)).toThrow(
      "a fixture's answer is not a production handler",
    );
  });

  test("throws, not loops, when the failure catalog gives internal-defect no status", () => {
    const bare = buildSkeleton({ ...rig, failures: new Map() }, "test");
    expect(() => send(bare, claim)).toThrow(
      "the coded failure catalog does not give internal-defect the status 500",
    );
  });

  test("sends an effect refusal only with the catalog status for its code", () => {
    const consume = signature("OP-EFF-02");
    const refused = consume.alternates.find((a) => a.kind === "effect.refused");
    const sample = sampleOf(rig.samples, refused?.schemaRef) as {
      payload: Record<string, unknown>;
    };
    const withCode = (code: string): unknown => ({
      ...sample,
      payload: { ...sample.payload, code },
    });
    const statusFor = (reply: unknown, status: number) => {
      const skeleton = buildSkeleton(rig, "test");
      skeleton.mount(
        consume.key,
        fixtureHandler(() => ({ status, reply })),
      );
      return send(skeleton, consume).status;
    };
    const grantStale = withCode("grant-stale");
    expect([403, 409, 200].map((s) => statusFor(grantStale, s))).toEqual([
      403, 500, 500,
    ]);
    const expired = withCode("reservation-expired");
    expect([403, 409, 200].map((s) => statusFor(expired, s))).toEqual([
      500, 409, 500,
    ]);
  });

  test("writes no delivery for a handler that answers a failing status", () => {
    const feed = rig.signatures.find(
      (s) =>
        s.key.startsWith("OP-HOST-") &&
        hubEndpoints(s).some((e) => e.direction === "hub-to-client"),
    );
    if (!feed) throw new Error("no host delivery in the registry");
    const endpoint = hubEndpoints(feed).find(
      (e) => e.direction === "hub-to-client",
    );
    if (!endpoint) throw new Error("no host delivery endpoint");
    const reply = sampleOf(rig.samples, feed.requestSchemaRef);
    const sent = (status: number) => {
      const skeleton = buildSkeleton(rig, "test");
      skeleton.mount(
        feed.key,
        fixtureHandler(() => ({ status, reply })),
      );
      return skeleton.deliver(feed.key, endpoint);
    };
    expect(sent(200).ok).toBe(true);
    expect(sent(500)).toMatchObject({ ok: false, code: "internal-defect" });
  });

  test("refuses a deferred, retired, non-Hub, wrong-listener or unknown mount in every mode", () => {
    for (const mode of ["test", "production"] as const) {
      const skeleton = buildSkeleton(rig, mode);
      const handler = fixtureFor(claim, rig.samples);
      const refusal = (key: string, at?: string) =>
        skeleton.mount(key, handler, at);
      expect(refusal(signature("OP-EXT-04").key)).toEqual({
        status: "refused",
        reason: "OP-EXT-04: deferred (scope later), never mounted",
      });
      expect(refusal(signature("OP-HOST-18").key)).toEqual({
        status: "refused",
        reason: "OP-HOST-18: retired, never mounted",
      });
      expect(refusal(signature("OP-EFF-05").key)).toEqual({
        status: "refused",
        reason: "OP-EFF-05: boundary outbound is not served on a Hub listener",
      });
      expect(refusal(claim.key, "feed")).toEqual({
        status: "refused",
        reason: "OP-HOST-04: the registry does not give it the feed listener",
      });
      expect(refusal("OP-HOST-99 no.such")).toEqual({
        status: "refused",
        reason: "OP-HOST-99 no.such: unknown signature",
      });
      expect(skeleton.advertised()).toEqual([]);
    }
  });

  test("reports a capability the skeleton does not have, naming the operation", () => {
    const skeleton = buildSkeleton(rig, "test");
    skeleton.mount(claim.key, fixtureFor(claim, rig.samples));
    expect(
      capabilityIssues(skeleton.advertised(), [
        "OP-HOST-04",
        "OP-HOST-18",
        "OP-EXT-04",
      ]),
    ).toEqual([
      "OP-HOST-18: false capability claim: declared, but no handler is mounted for it",
      "OP-EXT-04: false capability claim: declared, but no handler is mounted for it",
    ]);
    expect(capabilityIssues(skeleton.advertised(), [])).toEqual([
      "OP-HOST-04: mounted, but the map does not declare it",
    ]);
  });

  test("never sends a reply that is none of the route's declared messages", () => {
    const skeleton = buildSkeleton(rig, "test");
    const invented = { kind: "invented", v: 1, id: "x", payload: {} };
    skeleton.mount(
      claim.key,
      fixtureHandler(() => ({ status: 200, reply: invented })),
    );
    const response = send(skeleton, claim);
    expect(response.status).toBe(500);
    expect(response.body).not.toContain("invented");
    expect(response.reply).toMatchObject({
      kind: "error",
      payload: { code: "internal-defect" },
    });
  });

  test("sends only a webhook error reply that passes the generated error envelope", () => {
    const webhook = rig.signatures.find(
      (s) =>
        s.status === "cutover" &&
        hubEndpoints(s).some((e) => e.listener === "webhooks"),
    );
    const endpoint = webhook
      ? hubEndpoints(webhook).find((e) => e.listener === "webhooks")
      : undefined;
    if (!webhook || !endpoint) throw new Error("no cutover webhook signature");
    const wire = {
      ...methodAndPath(endpoint.route),
      listener: "webhooks",
      direction: endpoint.direction,
      body: "{}",
    };
    const answer = (reply: unknown) => {
      const skeleton = buildSkeleton(rig, "test");
      skeleton.mount(
        webhook.key,
        fixtureHandler(() => ({ status: 500, reply })),
      );
      return skeleton.handle(wire);
    };
    const malformed = answer({
      kind: "error",
      payload: { code: "internal-defect", reason: "written by a handler" },
    });
    expect(malformed.status).toBe(500);
    expect(malformed.body).not.toContain("written by a handler");
    expect(malformed.reply).toMatchObject({
      kind: "error",
      v: 1,
      payload: { code: "internal-defect" },
    });
    const valid = answer({
      kind: "error",
      v: 1,
      id: "err-1",
      payload: { code: "internal-defect", reason: "written by a handler" },
    });
    expect(valid.status).toBe(500);
    expect(valid.body).toContain("written by a handler");
  });

  test("answers internal-defect for a status the failure catalog does not give with that code", () => {
    const skeleton = buildSkeleton(rig, "test");
    const reply = {
      kind: "error",
      v: 1,
      id: "e1",
      payload: { code: "not-found", reason: "no" },
    };
    skeleton.mount(
      claim.key,
      fixtureHandler(() => ({ status: 418, reply })),
    );
    const response = send(skeleton, claim);
    expect(response.status).toBe(500);
    expect(response.reply).toMatchObject({
      payload: {
        code: "internal-defect",
        reason: "OP-HOST-04: 418 is not the catalog's status for not-found",
      },
    });
  });

  test("checks the skeleton's own statuses against the README's catalog", () => {
    expect(refusalIssues(failureCatalog(ROOT))).toEqual([]);
    const dir = copyRoot();
    const path = join(dir, "design/hub-protocol/README.md");
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace(
        "| `not-found` | `404` |",
        "| `not-found` | `410` |",
      ),
    );
    expect(refusalIssues(failureCatalog(dir))).toEqual([
      "skeleton answers 404 not-found, but the coded failure catalog gives not-found 410 status",
    ]);
  });
});

describe("the check", () => {
  test("exercises every endpoint on the tree and finds nothing wrong", async () => {
    const report = await verifyHubControllers({ root: ROOT });
    expect(report.failures).toEqual([]);
    expect(report.firstFailureMs).toBeNull();
    expect(report.counts.productionRefused).toBe(report.counts.endpoints);
    const expected = registryHubUnits();
    expect([...report.exercised].sort()).toEqual(expected);
    expect(new Set(report.exercised).size).toBe(report.exercised.length);
    expect(report.counts.requests).toBeGreaterThan(0);
  });

  test("reports OP-EFF-05 misfiled as a Hub endpoint and a retired route claimed", async () => {
    const eff = await verifyHubControllers({
      root: changedRow("OP-EFF-05", withCell(3, "hub")),
    });
    expect(eff.failures).toEqual([
      "OP-EFF-05: wrong boundary: expected outbound, the map says hub",
      "OP-EFF-05: false capability claim: declared, but no handler is mounted for it",
    ]);
    expect(eff.firstFailureMs).not.toBeNull();
    const retired = await verifyHubControllers({
      root: changedRow("OP-HOST-18", (cells) =>
        withCell(4, "cutover")(withCell(3, "hub")(cells)),
      ),
    });
    expect(retired.failures).toEqual([
      "OP-HOST-18: wrong boundary: expected retired, the map says hub",
      "OP-HOST-18: wrong status: expected retired, the map says cutover",
      "OP-HOST-18: false capability claim: declared, but no handler is mounted for it",
    ]);
  });

  test("stops with the cause when the failure catalog cannot be read", async () => {
    const dir = copyRoot();
    const path = join(dir, "design/hub-protocol/README.md");
    writeFileSync(
      path,
      readFileSync(path, "utf8").replace("| Code |", "| Error code |"),
    );
    const report = await verifyHubControllers({ root: dir });
    expect(report.failures).toContain(
      "skeleton answers 500 internal-defect, but the coded failure catalog gives internal-defect no status",
    );
    expect(() => caseSubject(dir)).toThrow("internal-defect no status");
  });

  test("stops the contract cases when a stand-in route's signature is deferred", () => {
    const dir = copyRoot();
    const path = join(dir, "design/hub-protocol/schemas/registry.json");
    const registry = JSON.parse(readFileSync(path, "utf8")) as {
      operations: { opId: string; scope: string }[];
    };
    const op = registry.operations.find((o) => o.opId === "OP-ID-01");
    if (!op) throw new Error("no OP-ID-01 in the registry");
    op.scope = "later";
    writeFileSync(path, `${JSON.stringify(registry, null, 2)}\n`);
    expect(() => caseSubject(dir)([])).toThrow(
      "the stand-in's POST /v1/epoch was refused: OP-ID-01: deferred (scope later), never mounted",
    );
  });

  test("finds a test-only import in a shipped package", () => {
    expect(isolationIssues(ROOT).issues).toEqual([]);
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-isolation-"));
    temps.push(dir);
    mkdirSync(join(dir, "packages/x/src"), { recursive: true });
    mkdirSync(join(dir, "plugin/y"), { recursive: true });
    writeFileSync(
      join(dir, "packages/x/src/a.ts"),
      'import { Skeleton } from "../../../tools/design/hub-controllers/skeleton.ts";\n',
    );
    writeFileSync(join(dir, "plugin/y/x.ts"), "export const x = 1;\n");
    writeFileSync(
      join(dir, "plugin/y/ok.ts"),
      '/** Statuses come from `tools/design/hub-contract/cases.ts`. */\nimport { x } from "./x.ts";\n',
    );
    writeFileSync(
      join(dir, "plugin/y/template.ts"),
      "await import(`../../tools/design/hub-contract/stand-in.ts`);\n",
    );
    expect(isolationIssues(dir)).toEqual({
      files: 4,
      issues: [
        "packages/x/src/a.ts: imports a test-only Hub controller module",
        "plugin/y/template.ts: imports a test-only Hub controller module",
      ],
    });
    rmSync(join(dir, "plugin"), { recursive: true });
    expect(isolationIssues(dir).issues).toContain(
      "plugin/: not found, so its imports were not checked",
    );
  });

  test("resolves every local import form the runtime does and fails closed on the rest", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-isolation-"));
    temps.push(dir);
    mkdirSync(join(dir, "packages/x/src"), { recursive: true });
    mkdirSync(join(dir, "plugin/y"), { recursive: true });
    mkdirSync(join(dir, "tools/design/hub-controllers"), { recursive: true });
    const skeleton = join(dir, "tools/design/hub-controllers/skeleton.ts");
    writeFileSync(skeleton, "export const Skeleton = 1;\n");
    writeFileSync(
      join(dir, "packages/x/src/index.ts"),
      "export const x = 1;\n",
    );
    writeFileSync(
      join(dir, "packages/x/package.json"),
      JSON.stringify({
        name: "@jig/x",
        exports: {
          ".": "./src/index.ts",
          "./controller": "../../tools/design/hub-controllers/skeleton.ts",
        },
      }),
    );
    writeFileSync(
      join(dir, "packages/x/src/absolute.ts"),
      `import { Skeleton } from ${JSON.stringify(skeleton)};\n`,
    );
    writeFileSync(
      join(dir, "packages/x/src/url.ts"),
      `import { Skeleton } from ${JSON.stringify(pathToFileURL(skeleton).href)};\n`,
    );
    writeFileSync(
      join(dir, "packages/x/src/via-package.ts"),
      'import { Skeleton } from "@jig/x/controller";\n',
    );
    writeFileSync(
      join(dir, "packages/x/src/alias.ts"),
      'import { Skeleton } from "@/tools/design/hub-controllers/skeleton.ts";\n',
    );
    writeFileSync(
      join(dir, "packages/x/src/dangling.ts"),
      'import { x } from "./missing.ts";\n',
    );
    writeFileSync(join(dir, "plugin/y/ok.ts"), "export const ok = 1;\n");
    expect(isolationIssues(dir)).toEqual({
      files: 7,
      issues: [
        "packages/x/src/absolute.ts: imports a test-only Hub controller module",
        "packages/x/src/alias.ts: imports @/tools/design/hub-controllers/skeleton.ts, which the gate cannot inspect",
        "packages/x/src/dangling.ts: imports ./missing.ts, which the gate cannot inspect",
        "packages/x/src/url.ts: imports a test-only Hub controller module",
        "packages/x/src/via-package.ts: imports a test-only Hub controller module",
      ],
    });
  });

  test("fails closed on a computed runtime import and still allows literal and type imports", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-isolation-"));
    temps.push(dir);
    mkdirSync(join(dir, "packages/x/src"), { recursive: true });
    mkdirSync(join(dir, "plugin/y"), { recursive: true });
    mkdirSync(join(dir, "tools/design/hub-controllers"), { recursive: true });
    writeFileSync(
      join(dir, "tools/design/hub-controllers/skeleton.ts"),
      "export const Skeleton = 1;\n",
    );
    writeFileSync(join(dir, "plugin/y/ok.ts"), "export const ok = 1;\n");
    writeFileSync(
      join(dir, "plugin/y/computed.ts"),
      'const prefix = "../../tools/design/hub-controllers";\nawait import(prefix + "/skeleton.ts");\n',
    );
    writeFileSync(
      join(dir, "plugin/y/template.ts"),
      `const name = "skeleton";\nawait import(\`../../tools/design/hub-controllers/\${name}.ts\`);\n`,
    );
    writeFileSync(
      join(dir, "plugin/y/required.ts"),
      'const name = "../../tools/design/hub-controllers/skeleton.ts";\nrequire(name);\n',
    );
    writeFileSync(
      join(dir, "plugin/y/mocked.ts"),
      'const name = "../../tools/design/hub-controllers/skeleton.ts";\nmock.module(name, () => ({}));\n',
    );
    writeFileSync(
      join(dir, "plugin/y/local-require.ts"),
      'function require(ok: boolean): void {\n  if (!ok) throw new Error("no");\n}\nrequire(true);\n',
    );
    writeFileSync(
      join(dir, "plugin/y/type-import.ts"),
      'export type T = typeof import("../../tools/design/hub-controllers/skeleton.ts");\n',
    );
    expect(isolationIssues(dir).issues).toEqual([
      "plugin/y/computed.ts: imports a computed module specifier, which the gate cannot inspect",
      "plugin/y/mocked.ts: imports a computed module specifier, which the gate cannot inspect",
      "plugin/y/required.ts: imports a computed module specifier, which the gate cannot inspect",
      "plugin/y/template.ts: imports a computed module specifier, which the gate cannot inspect",
    ]);
  });

  test("follows a local dependency in an excluded directory and fails closed on a missing fixture", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-isolation-"));
    temps.push(dir);
    mkdirSync(join(dir, "packages/x/src/generated"), { recursive: true });
    mkdirSync(join(dir, "packages/x/src/fixtures"), { recursive: true });
    mkdirSync(join(dir, "plugin/y"), { recursive: true });
    mkdirSync(join(dir, "tools/design/hub-controllers"), { recursive: true });
    writeFileSync(
      join(dir, "tools/design/hub-controllers/skeleton.ts"),
      "export const Skeleton = 1;\n",
    );
    writeFileSync(
      join(dir, "packages/x/src/generated/bridge.ts"),
      'import { Skeleton } from "../../../../tools/design/hub-controllers/skeleton.ts";\n',
    );
    writeFileSync(
      join(dir, "packages/x/src/main.ts"),
      'import "./generated/bridge.ts";\n',
    );
    writeFileSync(join(dir, "plugin/y/ok.ts"), "export const ok = 1;\n");
    expect(isolationIssues(dir).issues).toEqual([
      "packages/x/src/main.ts: imports a test-only Hub controller module",
    ]);
    writeFileSync(
      join(dir, "packages/x/src/generated/broken.js"),
      "export const = ;\n",
    );
    writeFileSync(
      join(dir, "packages/x/src/breaks.ts"),
      'import "./generated/broken.js";\n',
    );
    writeFileSync(
      join(dir, "packages/x/src/missing-fixture.ts"),
      'import "./fixtures/missing.ts";\n',
    );
    expect(isolationIssues(dir).issues).toEqual([
      "packages/x/src/breaks.ts: reaches packages/x/src/generated/broken.js, which could not be read or parsed: Failed to scan imports",
      "packages/x/src/main.ts: imports a test-only Hub controller module",
      "packages/x/src/missing-fixture.ts: imports ./fixtures/missing.ts, which the gate cannot inspect",
    ]);
  });

  test("fails the gate when a shipped root reaches a dependency it cannot scan", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-isolation-"));
    temps.push(dir);
    mkdirSync(join(dir, "packages/x/src"), { recursive: true });
    mkdirSync(join(dir, "plugin/y"), { recursive: true });
    mkdirSync(join(dir, "lib"), { recursive: true });
    writeFileSync(join(dir, "plugin/y/ok.ts"), "export const ok = 1;\n");
    writeFileSync(join(dir, "lib/broken.ts"), "export const = ;\n");
    writeFileSync(join(dir, "lib/loose.ts"), "export const = ;\n");
    writeFileSync(
      join(dir, "packages/x/src/depends.ts"),
      'import { broken } from "../../../lib/broken.ts";\n',
    );
    expect(isolationIssues(dir)).toEqual({
      files: 2,
      issues: [
        "packages/x/src/depends.ts: reaches lib/broken.ts, which could not be read or parsed: Failed to scan imports",
      ],
    });
  });

  test("the generation digest follows the lockfile, toolchain pins and formatter config", () => {
    const dir = mkdtempSync(join(tmpdir(), "jig-hub-generation-"));
    temps.push(dir);
    mkdirSync(join(dir, "packages/protocol"), { recursive: true });
    writeFileSync(
      join(dir, "packages/protocol/package.json"),
      JSON.stringify({
        name: "@jig/protocol",
        version: "0.0.0",
        type: "module",
      }),
    );
    writeFileSync(
      join(dir, "packages/turbo.json"),
      JSON.stringify({
        globalDependencies: ["bun.lock", "mise.toml", "package.json"],
      }),
    );
    writeFileSync(join(dir, "bun.lock"), "1\n");
    writeFileSync(join(dir, "mise.toml"), '[tools]\nbun = "1.4.4"\n');
    writeFileSync(
      join(dir, "package.json"),
      '{"packageManager":"bun@1.4.4"}\n',
    );
    writeFileSync(join(dir, "biome.json"), "{}\n");
    const digest = () => generatorInputDigest(dir);
    const start = digest();
    writeFileSync(join(dir, "bun.lock"), "2\n");
    const locked = digest();
    expect(locked).not.toBe(start);
    writeFileSync(join(dir, "mise.toml"), '[tools]\nbun = "2.0.0"\n');
    const pinned = digest();
    expect(pinned).not.toBe(locked);
    writeFileSync(join(dir, "biome.json"), '{"formatter":{}}\n');
    const formatted = digest();
    expect(formatted).not.toBe(pinned);
    writeFileSync(join(dir, "unrelated.txt"), "x\n");
    expect(digest()).toBe(formatted);
  });

  test("probes an absent request with its own kind even when a cutover route shares the locator", () => {
    const dir = changedRegistry((r) => {
      const deferred = registryOperation(r, "OP-EXT-05");
      deferred.route = "POST /v1/work/claim";
      deferred.audience = "host";
      deferred.direction = "client-to-hub";
    });
    const inventory = readInventory(dir);
    const seen: string[] = [];
    const codec: Codec = {
      read(wire) {
        seen.push(`${wire.listener} ${wire.method} ${wire.path} ${wire.body}`);
        return { ok: false, code: "not-found", reason: "probe" };
      },
      delivery: () => ({ ok: false, code: "not-found", reason: "delivery" }),
      errorOk: (message) => (message as { kind?: unknown }).kind === "error",
    };
    const rig: Rig = {
      signatures: inventory.signatures,
      bindings: {},
      samples: new Map(),
      codec,
      failures: failureCatalog(ROOT),
      legacyRoutes: [],
    };
    const tally = new Tally();
    exerciseAbsent(rig, tally);
    expect(tally.failures).toEqual([]);
    // In test mode the cutover route shares the locator; in production mode
    // nothing is mounted there, so the skeleton refuses before the codec.
    expect(seen).toEqual([
      'host POST /v1/work/claim {"kind":"slot.pool.acquire"}',
    ]);
  });

  test("exits 0 on the tree, 1 on a broken copy and 2 on a usage error", () => {
    const run = (...args: string[]) =>
      Bun.spawnSync(["bun", SCRIPT, ...args], {
        cwd: ROOT,
        stdout: "pipe",
        stderr: "pipe",
      });
    const ok = run();
    expectSpawnExit(ok, 0);
    expect(ok.stdout.toString()).toContain("hub controllers: OK");
    const broken = run(
      "--root",
      changedMap((lines) =>
        lines.filter((l) => !l.startsWith(rowStart("OP-HOST-04"))),
      ),
    );
    expectSpawnExit(broken, 1);
    expect(broken.stderr.toString()).toContain(
      "OP-HOST-04: missing from the map (omission)",
    );
    expect(broken.stderr.toString()).toContain("first failure after");
    expectSpawnExit(run("--bogus"), 2);
  });
});
