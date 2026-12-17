import { readFileSync } from "node:fs";
import { join } from "node:path";
import type Ajv2020 from "ajv/dist/2020";
import { isRecord } from "../../lib/record.ts";

export interface SemanticViolation {
  readonly rule: string;
  readonly message: string;
}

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

function checkTokenWindows(
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  const usage = payload.usage;
  if (!isRecord(usage) || !Array.isArray(usage.tokenBreakdown)) return;
  usage.tokenBreakdown.forEach((entry, index) => {
    if (!isRecord(entry)) return;
    const { startedAtMs, endedAtMs } = entry;
    if (
      typeof startedAtMs === "number" &&
      typeof endedAtMs === "number" &&
      endedAtMs < startedAtMs
    ) {
      out.push({
        rule: "token-breakdown-window",
        message: `payload.usage.tokenBreakdown[${index}] has endedAtMs (${endedAtMs}) < startedAtMs (${startedAtMs})`,
      });
    }
  });
}

function checkLeaseRenewAggregate(
  kind: unknown,
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  if (kind !== "lease.renew") return;
  const leases = Array.isArray(payload.leases) ? payload.leases.length : 0;
  const ownerLeases = Array.isArray(payload.ownerLeases)
    ? payload.ownerLeases.length
    : 0;
  const total = leases + ownerLeases;
  if (total < 1 || total > 200) {
    out.push({
      rule: "lease-renew-aggregate-limit",
      message: `lease.renew aggregate count (${total}) must be in 1..200`,
    });
  }
}

function checkReplyRetryConsistency(
  data: Record<string, unknown>,
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  if (!isRecord(data.meta)) return;
  const metaRetry = data.meta.retryMs;
  const payloadRetry = payload.retryMs;
  if (
    typeof metaRetry === "number" &&
    typeof payloadRetry === "number" &&
    metaRetry !== payloadRetry
  ) {
    out.push({
      rule: "retry-ms-mismatch",
      message: `${String(data.kind)} meta.retryMs (${metaRetry}) disagrees with payload.retryMs (${payloadRetry})`,
    });
  }
}

function checkDutyTargetKind(
  kind: unknown,
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  if (kind !== "duty.offered" || !isRecord(payload.target)) return;
  const targetKind = payload.target.dutyKind;
  if (typeof targetKind === "string" && payload.dutyKind !== targetKind) {
    out.push({
      rule: "duty-kind-mismatch",
      message: `duty.offered target.dutyKind (${targetKind}) disagrees with payload.dutyKind (${String(payload.dutyKind)})`,
    });
  }
}

function checkInventoryCompletePages(
  kind: unknown,
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  if (kind !== "intake.inventory.submit" || payload.complete !== true) return;
  if (
    typeof payload.totalPages !== "number" ||
    payload.totalPages !== payload.pageSeq
  ) {
    out.push({
      rule: "inventory-complete-total-pages",
      message: `intake.inventory.submit complete: true requires totalPages === pageSeq (${String(payload.pageSeq)})`,
    });
  }
}

function checkBurnChainProof(
  ev: Record<string, unknown>,
  journalSeq: number,
  checkpointSeq: number,
  out: SemanticViolation[],
): void {
  const { anchoredTipSeq, checkpointTipDigest, chainProof } = ev;
  if (!Array.isArray(chainProof) || chainProof.length === 0) return;
  const last = chainProof[chainProof.length - 1];
  const hasBurn = chainProof.some(
    (item) =>
      isRecord(item) &&
      item.seq === journalSeq &&
      item.entryKind === "burned-unused",
  );
  const badAnchor =
    typeof anchoredTipSeq === "number" && journalSeq <= anchoredTipSeq;
  const badTip =
    !isRecord(last) ||
    last.seq !== checkpointSeq ||
    last.entryDigest !== checkpointTipDigest;
  if (badAnchor || !hasBurn || badTip) {
    out.push({
      rule: "burn-chain-proof-invalid",
      message:
        "local-burn-attestation chainProof must link from anchoredTipSeq through burned-unused journalSeq to checkpointSeq/checkpointTipDigest",
    });
  }
}

function checkBurnCheckpointOrder(
  kind: unknown,
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  if (kind !== "effect.reconcile" || payload.resolution !== "confirmed-absent")
    return;
  const ev = payload.absenceEvidence;
  if (!isRecord(ev) || ev.kind !== "local-burn-attestation") return;
  const { checkpointSeq, journalSeq } = ev;
  if (typeof checkpointSeq !== "number" || typeof journalSeq !== "number")
    return;
  if (checkpointSeq < journalSeq) {
    out.push({
      rule: "burn-checkpoint-below-journal-seq",
      message: `local-burn-attestation checkpointSeq (${checkpointSeq}) must be >= journalSeq (${journalSeq})`,
    });
    return;
  }
  checkBurnChainProof(ev, journalSeq, checkpointSeq, out);
}

function checkNestedFrames(
  kind: unknown,
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  const list =
    kind === "host.batch"
      ? payload.events
      : kind === "host.resync"
        ? payload.activeOffers
        : undefined;
  if (!Array.isArray(list)) return;
  for (const item of list) {
    out.push(...checkSharedRuntimeSemantics(item));
  }
}

export function checkSharedRuntimeSemantics(
  data: unknown,
): readonly SemanticViolation[] {
  if (!isRecord(data) || !isRecord(data.payload)) return [];
  const violations: SemanticViolation[] = [];
  checkTokenWindows(data.payload, violations);
  checkLeaseRenewAggregate(data.kind, data.payload, violations);
  checkReplyRetryConsistency(data, data.payload, violations);
  checkDutyTargetKind(data.kind, data.payload, violations);
  checkInventoryCompletePages(data.kind, data.payload, violations);
  checkBurnCheckpointOrder(data.kind, data.payload, violations);
  checkNestedFrames(data.kind, data.payload, violations);
  return violations;
}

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

function lookupSchemaKindConst(
  schemaRef: string,
  schemaDocsByFile: ReadonlyMap<string, Record<string, unknown>>,
): string | undefined {
  const [file, fragment] = schemaRef.split("#");
  const defName = fragment?.replace(/^\/\$defs\//, "");
  if (file === undefined || defName === undefined) return undefined;
  const doc = schemaDocsByFile.get(file);
  if (doc === undefined || !isRecord(doc.$defs)) return undefined;
  const def = doc.$defs[defName];
  if (!isRecord(def) || !isRecord(def.properties)) return undefined;
  const kindProp = def.properties.kind;
  return isRecord(kindProp) && typeof kindProp.const === "string"
    ? kindProp.const
    : undefined;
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

function addStringPropKinds(
  list: unknown,
  prop: string,
  out: Set<string>,
): void {
  if (!Array.isArray(list)) return;
  for (const item of list) {
    if (isRecord(item) && typeof item[prop] === "string") out.add(item[prop]);
  }
}

function collectRegisteredReplyKinds(
  entry: Record<string, unknown>,
): Set<string> {
  const kinds = new Set<string>();
  if (typeof entry.replyKind === "string") kinds.add(entry.replyKind);
  addStringPropKinds(entry.alternateReplies, "kind", kinds);
  addStringPropKinds(entry.subOperations, "replyKind", kinds);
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

function checkRefAndKind(
  label: string,
  role: string,
  schemaRef: unknown,
  expectedKind: unknown,
  ctx: RegistryContext,
): void {
  if (schemaRef === undefined) return;
  if (typeof schemaRef !== "string") {
    ctx.failures.push(`registry ${label}: ${role}SchemaRef must be a string`);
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
  if (typeof expectedKind !== "string") return;
  const actualKind = lookupSchemaKindConst(schemaRef, ctx.schemaDocsByFile);
  if (actualKind !== expectedKind) {
    ctx.failures.push(
      `registry ${label}: ${role}Kind "${expectedKind}" mismatches schema const "${actualKind ?? "(none)"}" in ${schemaRef}`,
    );
  }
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
  ctx: RegistryContext,
): void {
  if (!Array.isArray(list)) return;
  list.forEach((item, index) => {
    if (!isRecord(item)) return;
    checkRefAndKind(
      `${opId}.${listName}[${index}]`,
      listName,
      item.schemaRef,
      item.kind,
      ctx,
    );
  });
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
    const subDir = readStr(sub, "direction");
    const subBindings = extractBindings(sub, parentVersion);
    for (const binding of subBindings) {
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
      ctx,
    );
    checkRefAndKind(label, "reply", sub.replySchemaRef, sub.replyKind, ctx);
  });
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
  const opDir = readStr(entry, "direction");
  const allBindings = extractBindings(entry, opVersion);
  for (const binding of allBindings) {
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
  checkCatalogRowParity(opId, entry, ctx);
  checkRefAndKind(
    opId,
    "request",
    entry.requestSchemaRef,
    entry.requestKind,
    ctx,
  );
  checkRefAndKind(opId, "reply", entry.replySchemaRef, entry.replyKind, ctx);
  checkNamedRefList(opId, "alternateReplies", entry.alternateReplies, ctx);
  checkNamedRefList(opId, "feedEvents", entry.feedEvents, ctx);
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
  checkNamedRefList("sharedFrames", "shared", raw.sharedFrames, ctx);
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
