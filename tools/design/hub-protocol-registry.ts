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

function checkErrorRetryConsistency(
  data: Record<string, unknown>,
  payload: Record<string, unknown>,
  out: SemanticViolation[],
): void {
  if (data.kind !== "error" || !isRecord(data.meta)) return;
  const metaRetry = data.meta.retryMs;
  const payloadRetry = payload.retryMs;
  if (
    typeof metaRetry === "number" &&
    typeof payloadRetry === "number" &&
    metaRetry !== payloadRetry
  ) {
    out.push({
      rule: "error-retry-ms-mismatch",
      message: `error meta.retryMs (${metaRetry}) disagrees with payload.retryMs (${payloadRetry})`,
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

export function checkSharedRuntimeSemantics(
  data: unknown,
): readonly SemanticViolation[] {
  if (!isRecord(data) || !isRecord(data.payload)) return [];
  const violations: SemanticViolation[] = [];
  checkTokenWindows(data.payload, violations);
  checkLeaseRenewAggregate(data.kind, data.payload, violations);
  checkErrorRetryConsistency(data, data.payload, violations);
  checkDutyTargetKind(data.kind, data.payload, violations);
  checkInventoryCompletePages(data.kind, data.payload, violations);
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

interface RegistryContext {
  readonly catalogRows: ReadonlyMap<string, CatalogRow>;
  readonly seen: Set<string>;
  readonly registeredRefs: Set<string>;
  readonly ajv: Ajv2020;
  readonly schemaIdByFile: ReadonlyMap<string, string>;
  readonly schemaDocsByFile: ReadonlyMap<string, Record<string, unknown>>;
  readonly failures: string[];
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
  const { opId, idempotencyClass, route } = entry;
  if (ctx.seen.has(opId)) ctx.failures.push(`registry.json: duplicate ${opId}`);
  ctx.seen.add(opId);
  if (typeof route !== "string" || route.length === 0) {
    ctx.failures.push(`registry ${opId}: missing non-empty route`);
  }
  if (
    typeof idempotencyClass !== "string" ||
    !VALID_IDEMPOTENCY.has(idempotencyClass)
  ) {
    ctx.failures.push(`registry ${opId}: invalid idempotencyClass`);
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
  checkSubOperations(opId, entry.subOperations, ctx);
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
    seen: new Set<string>(),
    registeredRefs: new Set<string>(),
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
