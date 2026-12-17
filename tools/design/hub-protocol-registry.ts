import { readFileSync } from "node:fs";
import { join } from "node:path";
import type Ajv2020 from "ajv/dist/2020";
import { isRecord } from "../../lib/record.ts";

export interface RegistryVerificationResult {
  readonly registryCount: number;
  readonly registeredRefs: ReadonlySet<string>;
}

interface CatalogRow {
  readonly opId: string;
  readonly kind: string;
  readonly scope: string;
  readonly idempotencyClass: string;
}

const VALID_IDEMPOTENCY = new Set([
  "read-idempotent",
  "state-idempotent",
  "keyed-replay",
  "at-most-once-no-retry",
  "local-one-use-handoff",
]);

const VALID_AUDIENCES = new Set([
  "host",
  "feed",
  "auth",
  "webhooks",
  "local",
  "outbound",
  "internal",
]);

const VALID_DIRECTIONS = new Set([
  "client-to-hub",
  "hub-to-client",
  "source-to-hub",
  "hub-to-source",
  "client-to-source",
  "admin-cli-to-hub",
  "hub-internal",
  "dispatcher-to-worker",
  "worker-to-dispatcher",
  "person-to-harness",
  "retired",
]);

const SUB_CATALOG_FILES = [
  "catalog-identity-and-sources.md",
  "catalog-host-and-worker.md",
  "catalog-effects-and-extensions.md",
] as const;

const CATALOG_ROW_RE =
  /^\|\s*`(OP-(?:ID|SRC|VIEW|HOST|WORK|EFF|EXT)-\d{2})`\s*\|\s*`([^`]+)`\s*\|\s*`[^`]+`\s*\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|/gm;

function parseCatalogRows(catalogText: string): Map<string, CatalogRow> {
  const rows = new Map<string, CatalogRow>();
  for (const match of catalogText.matchAll(CATALOG_ROW_RE)) {
    const [, opId, kind, scope, idempotencyClass] = match;
    if (
      opId !== undefined &&
      kind !== undefined &&
      scope !== undefined &&
      idempotencyClass !== undefined
    ) {
      rows.set(opId, { opId, kind, scope, idempotencyClass });
    }
  }
  return rows;
}

function lookupSchemaPropertyConst(
  schemaRef: string,
  propName: string,
  schemaDocsByFile: ReadonlyMap<string, Record<string, unknown>>,
): unknown {
  const [file, fragment] = schemaRef.split("#");
  const defName = fragment?.replace(/^\/\$defs\//, "");
  if (file === undefined || defName === undefined) return undefined;
  const doc = schemaDocsByFile.get(file);
  if (doc === undefined || !isRecord(doc.$defs)) return undefined;
  const def = doc.$defs[defName];
  if (!isRecord(def) || !isRecord(def.properties)) return undefined;
  const prop = def.properties[propName];
  return isRecord(prop) ? prop.const : undefined;
}

function lookupSchemaKindConst(
  schemaRef: string,
  schemaDocsByFile: ReadonlyMap<string, Record<string, unknown>>,
): string | undefined {
  const val = lookupSchemaPropertyConst(schemaRef, "kind", schemaDocsByFile);
  return typeof val === "string" ? val : undefined;
}

interface RouteBinding {
  readonly route: string;
  readonly audience: string;
  readonly direction: string;
  readonly version: number;
  readonly mcpTool?: string;
}

interface SubCatalogSection {
  readonly transportLine: string;
  readonly body: string;
}

interface RegistryContext {
  readonly catalogRows: ReadonlyMap<string, CatalogRow>;
  readonly subCatalogSections: ReadonlyMap<string, SubCatalogSection>;
  readonly seen: Set<string>;
  readonly registeredRefs: Set<string>;
  readonly routeKeys: Map<string, string>;
  readonly ajv: Ajv2020;
  readonly schemaIdByFile: ReadonlyMap<string, string>;
  readonly schemaDocsByFile: ReadonlyMap<string, Record<string, unknown>>;
  readonly failures: string[];
}

function parseSubCatalogSections(
  protocolDir: string,
): Map<string, SubCatalogSection> {
  const sections = new Map<string, SubCatalogSection>();
  const headingRe =
    /^### `(OP-(?:ID|SRC|VIEW|HOST|WORK|EFF|EXT)-\d{2})`[^\n]*$/gm;
  for (const file of SUB_CATALOG_FILES) {
    const text = readFileSync(join(protocolDir, file), "utf8");
    const matches = [...text.matchAll(headingRe)];
    matches.forEach((match, idx) => {
      const opId = match[1];
      const start = match.index ?? 0;
      const end = matches[idx + 1]?.index ?? text.length;
      if (opId === undefined) return;
      const body = text.slice(start, end);
      const transportMatch =
        /^- \*\*Transport \/ Route & Proof:\*\* (.+)$/m.exec(body);
      sections.set(opId, {
        transportLine: transportMatch?.[1] ?? "",
        body,
      });
    });
  }
  return sections;
}

function readStr(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  return typeof val === "string" ? val : "";
}

function toRouteBinding(
  item: Record<string, unknown>,
  defaultVersion: number,
): RouteBinding {
  const version =
    typeof item.version === "number" ? item.version : defaultVersion;
  const mcpTool = typeof item.mcpTool === "string" ? item.mcpTool : undefined;
  return {
    route: readStr(item, "route"),
    audience: readStr(item, "audience"),
    direction: readStr(item, "direction"),
    version,
    ...(mcpTool !== undefined ? { mcpTool } : {}),
  };
}

function extractBindings(
  entry: Record<string, unknown>,
  defaultVersion: number,
): RouteBinding[] {
  const rawBindings = Array.isArray(entry.bindings) ? entry.bindings : [entry];
  return rawBindings
    .filter(isRecord)
    .map((item) => toRouteBinding(item, defaultVersion));
}

function checkRouteCollision(
  opId: string,
  label: string,
  binding: RouteBinding,
  requestKind: unknown,
  ctx: RegistryContext,
): void {
  const isHttp =
    binding.route.startsWith("POST /") || binding.route.startsWith("GET /");
  if (binding.direction !== "client-to-hub" || !isHttp) return;
  const reqKey = typeof requestKind === "string" ? requestKind : "*";
  const routeKey = `${binding.audience}|${binding.route}|${binding.mcpTool ?? ""}|v${binding.version}|${reqKey}`;
  const owner = ctx.routeKeys.get(routeKey);
  if (owner !== undefined && owner !== opId) {
    ctx.failures.push(
      `registry ${label}: route binding "${routeKey}" collides with ${owner}`,
    );
  }
  ctx.routeKeys.set(routeKey, opId);
}

function validateBindingVersionAndDirection(
  label: string,
  binding: RouteBinding,
  expectedVersion: number,
  expectedDirection: string,
  failures: string[],
): void {
  if (binding.version !== expectedVersion) {
    failures.push(
      `registry ${label}: binding version ${binding.version} mismatches operation version ${expectedVersion}`,
    );
  }
  const allowedDir =
    binding.route === "admin-cli" ? "admin-cli-to-hub" : expectedDirection;
  if (binding.direction !== allowedDir) {
    failures.push(
      `registry ${label}: binding direction "${binding.direction}" mismatches expected "${allowedDir}"`,
    );
  }
}

function expectedAudiencesForRoute(
  route: string,
): readonly string[] | undefined {
  if (route.includes(" /v1/")) return ["host"];
  if (route.includes(" /feed/") || route === "GET /health")
    return ["feed", "auth"];
  if (route.includes(" /webhooks/")) return ["webhooks"];
  if (route === "POST /mcp") return ["feed"];
  return undefined;
}

function checkRouteAudienceNamespace(
  label: string,
  binding: RouteBinding,
  failures: string[],
): void {
  const allowed = expectedAudiencesForRoute(binding.route);
  if (allowed !== undefined && !allowed.includes(binding.audience)) {
    failures.push(
      `registry ${label}: route "${binding.route}" cannot bind to audience "${binding.audience}" (expected ${allowed.join("|")})`,
    );
  }
}

function validateOneBinding(
  opId: string,
  label: string,
  binding: RouteBinding,
  expectedVersion: number,
  expectedDirection: string,
  requestKind: unknown,
  ctx: RegistryContext,
): void {
  if (binding.route.length === 0) {
    ctx.failures.push(`registry ${label}: missing non-empty route`);
  }
  if (!VALID_AUDIENCES.has(binding.audience)) {
    ctx.failures.push(
      `registry ${label}: invalid audience "${binding.audience}"`,
    );
  }
  if (!VALID_DIRECTIONS.has(binding.direction)) {
    ctx.failures.push(
      `registry ${label}: invalid direction "${binding.direction}"`,
    );
  }
  checkRouteAudienceNamespace(label, binding, ctx.failures);
  validateBindingVersionAndDirection(
    label,
    binding,
    expectedVersion,
    expectedDirection,
    ctx.failures,
  );
  checkRouteCollision(opId, label, binding, requestKind, ctx);
}

const HTTP_ROUTE_RE = /`((?:GET|POST) \/(?:v1|feed|health|webhooks)[^`]*)`/g;
const MCP_TOOL_RE = /`POST \/mcp`\s*\(`(hub_[a-z_]+)`\)/;
const TRANSPORT_REPLY_PAIR_RE = /reply \(`([a-z0-9.-]+)` or `([a-z0-9.-]+)`\)/;
const SUBOP_TUPLE_RE =
  /`((?:GET|POST) \/[^`]+)` \(`([a-z0-9.-]+)` → `([a-z0-9.-]+)`, `([a-z-]+)`\)/g;
const ROUTE_REPLY_RE = /`((?:GET|POST) \/[^`]+)` → `([a-z0-9.-]+)`/g;

function hasExactTuple(
  bindings: readonly RouteBinding[],
  route: string,
  audience: string,
  version: number,
  direction: string,
): boolean {
  return bindings.some(
    (b) =>
      b.route === route &&
      b.audience === audience &&
      b.version === version &&
      b.direction === direction,
  );
}

function extractDeclaredHttpRoutes(transportLine: string): Set<string> {
  const routes = new Set<string>();
  for (const match of transportLine.matchAll(HTTP_ROUTE_RE)) {
    const route = match[1];
    if (route !== undefined && !route.includes("{")) routes.add(route);
  }
  return routes;
}

function checkOneCatalogRoute(
  opId: string,
  route: string,
  needsFeedAuth: boolean,
  version: number,
  direction: string,
  bindings: readonly RouteBinding[],
  failures: string[],
): void {
  const isFeedPath = route.startsWith("POST /feed/") || route === "GET /health";
  if (needsFeedAuth && isFeedPath) {
    for (const aud of ["feed", "auth"]) {
      if (!hasExactTuple(bindings, route, aud, version, direction)) {
        failures.push(
          `registry ${opId}: missing exact ${aud} binding tuple for "${route}"`,
        );
      }
    }
    return;
  }
  const matched = bindings.some(
    (b) =>
      b.route === route && b.version === version && b.direction === direction,
  );
  if (!matched) {
    failures.push(
      `registry ${opId}: catalog route "${route}" missing matching binding tuple`,
    );
  }
}

function checkCatalogRouteTuples(
  opId: string,
  transportLine: string,
  version: number,
  direction: string,
  bindings: readonly RouteBinding[],
  failures: string[],
): void {
  const declaredRoutes = extractDeclaredHttpRoutes(transportLine);
  const needsFeedAuth = transportLine.includes("`feed`/`auth`");
  for (const route of declaredRoutes) {
    checkOneCatalogRoute(
      opId,
      route,
      needsFeedAuth,
      version,
      direction,
      bindings,
      failures,
    );
  }
  checkNoStrayHttpBindings(opId, declaredRoutes, bindings, failures);
}

function checkNoStrayHttpBindings(
  opId: string,
  declaredRoutes: ReadonlySet<string>,
  bindings: readonly RouteBinding[],
  failures: string[],
): void {
  if (declaredRoutes.size === 0) return;
  for (const b of bindings) {
    const isHttp =
      (b.route.startsWith("POST /") || b.route.startsWith("GET /")) &&
      b.route !== "POST /mcp";
    if (isHttp && !declaredRoutes.has(b.route)) {
      failures.push(
        `registry ${opId}: binding route "${b.route}" (${b.audience}) is not declared in catalog transport`,
      );
    }
  }
}

function checkCatalogMcpBinding(
  opId: string,
  transportLine: string,
  version: number,
  bindings: readonly RouteBinding[],
  failures: string[],
): void {
  const mcpTool = MCP_TOOL_RE.exec(transportLine)?.[1];
  if (mcpTool === undefined) return;
  const matched = bindings.some(
    (b) =>
      b.route === "POST /mcp" &&
      b.audience === "feed" &&
      b.version === version &&
      b.direction === "client-to-hub" &&
      b.mcpTool === mcpTool,
  );
  if (!matched) {
    failures.push(
      `registry ${opId}: catalog declares MCP tool "${mcpTool}" missing exact POST /mcp binding tuple`,
    );
  }
}

function addVerifiedReplyKinds(
  list: unknown,
  kindProp: string,
  refProp: string,
  out: Set<string>,
): void {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (
      isRecord(item) &&
      typeof item[kindProp] === "string" &&
      typeof item[refProp] === "string" &&
      item[refProp].length > 0
    ) {
      out.add(item[kindProp]);
    }
  }
}

function collectRegisteredReplyKinds(
  entry: Record<string, unknown>,
): Set<string> {
  const kinds = new Set<string>();
  if (
    typeof entry.replyKind === "string" &&
    typeof entry.replySchemaRef === "string" &&
    entry.replySchemaRef.length > 0
  ) {
    kinds.add(entry.replyKind);
  }
  addVerifiedReplyKinds(entry.alternateReplies, "kind", "schemaRef", kinds);
  addVerifiedReplyKinds(
    entry.subOperations,
    "replyKind",
    "replySchemaRef",
    kinds,
  );
  return kinds;
}

function checkExpectedBodyReply(
  opId: string,
  body: string,
  needle: string,
  replyKind: string,
  registered: ReadonlySet<string>,
  failures: string[],
): void {
  if (body.includes(needle) && !registered.has(replyKind)) {
    failures.push(
      `registry ${opId}: catalog declares ${replyKind} missing from alternateReplies`,
    );
  }
}

function checkCatalogDeclaredReplies(
  opId: string,
  section: SubCatalogSection,
  entry: Record<string, unknown>,
  failures: string[],
): void {
  const registered = collectRegisteredReplyKinds(entry);
  const pair = TRANSPORT_REPLY_PAIR_RE.exec(section.transportLine);
  for (const kind of [pair?.[1], pair?.[2]]) {
    if (kind !== undefined && !registered.has(kind)) {
      failures.push(
        `registry ${opId}: catalog declares reply "${kind}" missing from operation replies/alternateReplies`,
      );
    }
  }
  checkExpectedBodyReply(
    opId,
    section.body,
    "or `worker.refused`",
    "worker.refused",
    registered,
    failures,
  );
  checkExpectedBodyReply(
    opId,
    section.body,
    "returns `worker.evidence.superseded`",
    "worker.evidence.superseded",
    registered,
    failures,
  );
}

type OwnerSlice = {
  readonly route: string;
  readonly requestKind: string;
  readonly replyKind: string;
  readonly idempotencyClass: string;
  readonly direction: string;
  readonly bindings: readonly RouteBinding[];
};

function toOwnerSlice(
  record: Record<string, unknown>,
  version: number,
): OwnerSlice {
  return {
    route: readStr(record, "route"),
    requestKind: readStr(record, "requestKind"),
    replyKind: readStr(record, "replyKind"),
    idempotencyClass: readStr(record, "idempotencyClass"),
    direction: readStr(record, "direction"),
    bindings: extractBindings(record, version),
  };
}

function buildOwnerSlices(
  entry: Record<string, unknown>,
  version: number,
): OwnerSlice[] {
  const slices = [toOwnerSlice(entry, version)];
  if (!Array.isArray(entry.subOperations)) return slices;
  for (const sub of entry.subOperations) {
    if (isRecord(sub)) slices.push(toOwnerSlice(sub, version));
  }
  return slices;
}

function checkCatalogSubOpTuples(
  opId: string,
  section: SubCatalogSection,
  slices: readonly OwnerSlice[],
  version: number,
  failures: string[],
): void {
  const needsFeedAuth = section.transportLine.includes("`feed`/`auth`");
  for (const match of section.body.matchAll(SUBOP_TUPLE_RE)) {
    const [, route, reqKind, repKind, idem] = match;
    if (!route || !reqKind || !repKind || !idem) continue;
    const owner = slices.find(
      (s) =>
        s.route === route &&
        s.requestKind === reqKind &&
        s.replyKind === repKind &&
        s.idempotencyClass === idem,
    );
    if (owner === undefined) {
      failures.push(
        `registry ${opId}: catalog sub-operation "${reqKind}" -> "${repKind}" (${idem}) missing exact route "${route}"`,
      );
      continue;
    }
    checkOneCatalogRoute(
      opId,
      route,
      needsFeedAuth,
      version,
      owner.direction,
      owner.bindings,
      failures,
    );
  }
}

function checkCatalogRouteReplies(
  opId: string,
  section: SubCatalogSection,
  slices: readonly OwnerSlice[],
  failures: string[],
): void {
  for (const match of section.body.matchAll(ROUTE_REPLY_RE)) {
    const [, route, repKind] = match;
    if (!route || !repKind) continue;
    const matched = slices.some(
      (s) => s.route === route && s.replyKind === repKind,
    );
    if (!matched) {
      failures.push(
        `registry ${opId}: catalog route "${route}" -> "${repKind}" missing matching owner slice`,
      );
    }
  }
}

function checkCatalogRouteBindings(
  opId: string,
  entry: Record<string, unknown>,
  bindings: readonly RouteBinding[],
  ctx: RegistryContext,
): void {
  if (entry.scope !== "cutover") return;
  const section = ctx.subCatalogSections.get(opId);
  if (section === undefined) return;
  const version = typeof entry.version === "number" ? entry.version : 1;
  const direction = readStr(entry, "direction");
  checkCatalogRouteTuples(
    opId,
    section.transportLine,
    version,
    direction,
    bindings,
    ctx.failures,
  );
  checkCatalogMcpBinding(
    opId,
    section.transportLine,
    version,
    bindings,
    ctx.failures,
  );
  checkCatalogDeclaredReplies(opId, section, entry, ctx.failures);
  if (Array.isArray(entry.subOperations) && entry.subOperations.length > 0) {
    const slices = buildOwnerSlices(entry, version);
    checkCatalogSubOpTuples(opId, section, slices, version, ctx.failures);
    checkCatalogRouteReplies(opId, section, slices, ctx.failures);
  }
}

function resolveFullSchemaRef(
  schemaRef: string,
  schemaIdByFile: ReadonlyMap<string, string>,
): string | undefined {
  const [file, fragment] = schemaRef.split("#");
  if (file === undefined || fragment === undefined) return undefined;
  const baseId = schemaIdByFile.get(file);
  return baseId !== undefined ? `${baseId}#${fragment}` : undefined;
}

function lookupSchemaVersionConst(
  schemaRef: string,
  schemaDocsByFile: ReadonlyMap<string, Record<string, unknown>>,
): number | undefined {
  const val = lookupSchemaPropertyConst(schemaRef, "v", schemaDocsByFile);
  return typeof val === "number" ? val : undefined;
}

function checkSchemaKindAndVersion(
  label: string,
  role: string,
  schemaRef: string,
  expectedKind: unknown,
  expectedVersion: number | undefined,
  ctx: RegistryContext,
): void {
  if (typeof expectedKind === "string") {
    const actualKind = lookupSchemaKindConst(schemaRef, ctx.schemaDocsByFile);
    if (actualKind !== expectedKind) {
      ctx.failures.push(
        `registry ${label}: ${role}Kind "${expectedKind}" mismatches schema const "${actualKind ?? "(none)"}" in ${schemaRef}`,
      );
    }
  }
  if (expectedVersion !== undefined) {
    const actualV = lookupSchemaVersionConst(schemaRef, ctx.schemaDocsByFile);
    if (actualV !== undefined && actualV !== expectedVersion) {
      ctx.failures.push(
        `registry ${label}: ${role} schema ${schemaRef} version ${actualV} mismatches operation version ${expectedVersion}`,
      );
    }
  }
}

function checkRefAndKind(
  label: string,
  role: string,
  schemaRef: unknown,
  expectedKind: unknown,
  expectedVersion: number | undefined,
  ctx: RegistryContext,
): void {
  if (schemaRef === undefined) {
    if (typeof expectedKind === "string") {
      ctx.failures.push(
        `registry ${label}: ${role}Kind "${expectedKind}" missing required ${role}SchemaRef`,
      );
    }
    return;
  }
  if (typeof schemaRef !== "string" || schemaRef.length === 0) {
    ctx.failures.push(
      `registry ${label}: ${role}SchemaRef must be a non-empty string`,
    );
    return;
  }
  const fullRef = resolveFullSchemaRef(schemaRef, ctx.schemaIdByFile);
  if (fullRef === undefined || ctx.ajv.getSchema(fullRef) === undefined) {
    ctx.failures.push(
      `registry ${label}: unresolved ${role}SchemaRef "${schemaRef}"`,
    );
    return;
  }
  ctx.registeredRefs.add(schemaRef);
  checkSchemaKindAndVersion(
    label,
    role,
    schemaRef,
    expectedKind,
    expectedVersion,
    ctx,
  );
}

function checkCatalogRowParity(
  opId: string,
  entry: Record<string, unknown>,
  ctx: RegistryContext,
): void {
  const row = ctx.catalogRows.get(opId);
  if (row === undefined) {
    ctx.failures.push(`registry ${opId}: missing table row in catalog.md`);
    return;
  }
  const { kind, scope, idempotencyClass } = entry;
  if (
    row.kind !== kind ||
    row.scope !== scope ||
    row.idempotencyClass !== idempotencyClass
  ) {
    ctx.failures.push(
      `registry ${opId}: mismatch vs catalog.md (${String(kind)}/${String(scope)}/${String(idempotencyClass)} != ${row.kind}/${row.scope}/${row.idempotencyClass})`,
    );
  }
}

function checkNamedRefList(
  opId: string,
  listName: string,
  list: unknown,
  expectedVersion: number | undefined,
  ctx: RegistryContext,
): void {
  if (!Array.isArray(list)) return;
  list.forEach((item, index) => {
    if (!isRecord(item)) return;
    const label = `${opId}.${listName}[${index}]`;
    if (typeof item.schemaRef !== "string" || item.schemaRef.length === 0) {
      ctx.failures.push(`registry ${label}: missing required schemaRef`);
      return;
    }
    checkRefAndKind(
      label,
      listName,
      item.schemaRef,
      item.kind,
      expectedVersion,
      ctx,
    );
  });
}

function checkSubOpRouteOwnership(
  label: string,
  ownerKind: "parent operation" | "sub-operation",
  expectedRoute: string,
  binding: RouteBinding,
  failures: string[],
): void {
  const isSpecial =
    binding.route === "admin-cli" || binding.route === "POST /mcp";
  if (
    !isSpecial &&
    expectedRoute.length > 0 &&
    binding.route !== expectedRoute
  ) {
    failures.push(
      `registry ${label}: binding route "${binding.route}" (${binding.audience}) does not match ${ownerKind} route "${expectedRoute}"`,
    );
  }
}

function checkSubOperations(
  opId: string,
  list: unknown,
  parentVersion: number,
  allBindings: RouteBinding[],
  ctx: RegistryContext,
): void {
  if (!Array.isArray(list)) return;
  list.forEach((sub, index) => {
    if (!isRecord(sub)) return;
    const label = `${opId}.subOperations[${index}]`;
    if (
      typeof sub.idempotencyClass !== "string" ||
      !VALID_IDEMPOTENCY.has(sub.idempotencyClass)
    ) {
      ctx.failures.push(`registry ${label}: invalid idempotencyClass`);
    }
    const subRoute = readStr(sub, "route");
    const subDir = readStr(sub, "direction");
    const subBindings = extractBindings(sub, parentVersion);
    for (const binding of subBindings) {
      checkSubOpRouteOwnership(
        label,
        "sub-operation",
        subRoute,
        binding,
        ctx.failures,
      );
      validateOneBinding(
        opId,
        label,
        binding,
        parentVersion,
        subDir,
        sub.requestKind,
        ctx,
      );
      allBindings.push(binding);
    }
    checkRefAndKind(
      label,
      "request",
      sub.requestSchemaRef,
      sub.requestKind,
      parentVersion,
      ctx,
    );
    checkRefAndKind(
      label,
      "reply",
      sub.replySchemaRef,
      sub.replyKind,
      parentVersion,
      ctx,
    );
  });
}

function validateParentBindings(
  opId: string,
  entry: Record<string, unknown>,
  opVersion: number,
  ctx: RegistryContext,
): RouteBinding[] {
  const opDir = readStr(entry, "direction");
  const opRoute = readStr(entry, "route");
  const hasSubOps =
    Array.isArray(entry.subOperations) && entry.subOperations.length > 0;
  const allBindings = extractBindings(entry, opVersion);
  for (const binding of allBindings) {
    if (hasSubOps) {
      checkSubOpRouteOwnership(
        opId,
        "parent operation",
        opRoute,
        binding,
        ctx.failures,
      );
    }
    validateOneBinding(
      opId,
      opId,
      binding,
      opVersion,
      opDir,
      entry.requestKind,
      ctx,
    );
  }
  return allBindings;
}

function verifyRegistryEntry(
  entry: unknown,
  index: number,
  ctx: RegistryContext,
): void {
  if (!isRecord(entry) || typeof entry.opId !== "string") {
    ctx.failures.push(`registry.json[${index}]: missing string opId`);
    return;
  }
  const { opId, idempotencyClass } = entry;
  if (ctx.seen.has(opId)) ctx.failures.push(`registry.json: duplicate ${opId}`);
  ctx.seen.add(opId);
  if (
    typeof idempotencyClass !== "string" ||
    !VALID_IDEMPOTENCY.has(idempotencyClass)
  ) {
    ctx.failures.push(`registry ${opId}: invalid idempotencyClass`);
  }
  const opVersion = typeof entry.version === "number" ? entry.version : 1;
  const allBindings = validateParentBindings(opId, entry, opVersion, ctx);
  checkCatalogRowParity(opId, entry, ctx);
  checkRefAndKind(
    opId,
    "request",
    entry.requestSchemaRef,
    entry.requestKind,
    opVersion,
    ctx,
  );
  checkRefAndKind(
    opId,
    "reply",
    entry.replySchemaRef,
    entry.replyKind,
    opVersion,
    ctx,
  );
  checkNamedRefList(
    opId,
    "alternateReplies",
    entry.alternateReplies,
    opVersion,
    ctx,
  );
  checkNamedRefList(opId, "feedEvents", entry.feedEvents, opVersion, ctx);
  checkSubOperations(opId, entry.subOperations, opVersion, allBindings, ctx);
  checkCatalogRouteBindings(opId, entry, allBindings, ctx);
}

function isVersionedEnvelopeDef(def: unknown): boolean {
  if (!isRecord(def) || !isRecord(def.properties)) return false;
  const { kind, v } = def.properties;
  return (
    isRecord(kind) &&
    typeof kind.const === "string" &&
    isRecord(v) &&
    v.const === 1
  );
}

function checkAllEnvelopeDefsRegistered(ctx: RegistryContext): void {
  for (const [file, doc] of ctx.schemaDocsByFile) {
    if (!isRecord(doc.$defs)) continue;
    for (const [defName, def] of Object.entries(doc.$defs)) {
      const ref = `${file}#/$defs/${defName}`;
      if (isVersionedEnvelopeDef(def) && !ctx.registeredRefs.has(ref)) {
        ctx.failures.push(
          `schema envelope ${ref} is not registered in schemas/registry.json`,
        );
      }
    }
  }
}

export function verifyOperationRegistry(
  protocolDir: string,
  ajv: Ajv2020,
  schemaIdByFile: ReadonlyMap<string, string>,
  schemaDocsByFile: ReadonlyMap<string, Record<string, unknown>>,
  failures: string[],
): RegistryVerificationResult {
  const raw: unknown = JSON.parse(
    readFileSync(join(protocolDir, "schemas", "registry.json"), "utf8"),
  );
  const empty = { registryCount: 0, registeredRefs: new Set<string>() };
  if (!isRecord(raw) || !Array.isArray(raw.operations)) {
    failures.push("schemas/registry.json must contain an operations array");
    return empty;
  }
  const catalogRows = parseCatalogRows(
    readFileSync(join(protocolDir, "catalog.md"), "utf8"),
  );
  const ctx: RegistryContext = {
    catalogRows,
    subCatalogSections: parseSubCatalogSections(protocolDir),
    seen: new Set<string>(),
    registeredRefs: new Set<string>(),
    routeKeys: new Map<string, string>(),
    ajv,
    schemaIdByFile,
    schemaDocsByFile,
    failures,
  };
  checkNamedRefList("sharedFrames", "shared", raw.sharedFrames, undefined, ctx);
  raw.operations.forEach((entry, index) => {
    verifyRegistryEntry(entry, index, ctx);
  });
  for (const opId of catalogRows.keys()) {
    if (!ctx.seen.has(opId)) {
      failures.push(`catalog.md ${opId}: missing from schemas/registry.json`);
    }
  }
  checkAllEnvelopeDefsRegistered(ctx);
  return { registryCount: ctx.seen.size, registeredRefs: ctx.registeredRefs };
}
