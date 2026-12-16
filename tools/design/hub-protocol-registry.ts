import { readFileSync } from "node:fs";
import { join } from "node:path";
import type Ajv2020 from "ajv/dist/2020";
import { isRecord } from "../../lib/record.ts";

export interface SemanticViolation {
  readonly rule: string;
  readonly message: string;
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

export function checkSharedRuntimeSemantics(
  data: unknown,
): readonly SemanticViolation[] {
  if (!isRecord(data) || !isRecord(data.payload)) return [];
  const violations: SemanticViolation[] = [];
  checkTokenWindows(data.payload, violations);
  checkLeaseRenewAggregate(data.kind, data.payload, violations);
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
  opId: string,
  role: "request" | "reply",
  schemaRef: unknown,
  expectedKind: unknown,
  ctx: RegistryContext,
): void {
  if (schemaRef === undefined) return;
  if (typeof schemaRef !== "string") {
    ctx.failures.push(`registry ${opId}: ${role}SchemaRef must be a string`);
    return;
  }
  const fullRef = resolveFullSchemaRef(schemaRef, ctx.schemaIdByFile);
  if (fullRef === undefined || ctx.ajv.getSchema(fullRef) === undefined) {
    ctx.failures.push(
      `registry ${opId}: unresolved ${role}SchemaRef "${schemaRef}"`,
    );
    return;
  }
  if (typeof expectedKind !== "string") return;
  const actualKind = lookupSchemaKindConst(schemaRef, ctx.schemaDocsByFile);
  if (actualKind !== expectedKind) {
    ctx.failures.push(
      `registry ${opId}: ${role}Kind "${expectedKind}" mismatches schema const "${actualKind ?? "(none)"}" in ${schemaRef}`,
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
  if (ctx.seen.has(opId)) {
    ctx.failures.push(`registry.json: duplicate opId ${opId}`);
  }
  ctx.seen.add(opId);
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
}

export function verifyOperationRegistry(
  protocolDir: string,
  ajv: Ajv2020,
  schemaIdByFile: ReadonlyMap<string, string>,
  schemaDocsByFile: ReadonlyMap<string, Record<string, unknown>>,
  failures: string[],
): number {
  const raw: unknown = JSON.parse(
    readFileSync(join(protocolDir, "schemas", "registry.json"), "utf8"),
  );
  if (!isRecord(raw) || !Array.isArray(raw.operations)) {
    failures.push("schemas/registry.json must contain an operations array");
    return 0;
  }
  const catalogRows = parseCatalogRows(
    readFileSync(join(protocolDir, "catalog.md"), "utf8"),
  );
  const ctx: RegistryContext = {
    catalogRows,
    seen: new Set<string>(),
    ajv,
    schemaIdByFile,
    schemaDocsByFile,
    failures,
  };
  raw.operations.forEach((entry, index) => {
    verifyRegistryEntry(entry, index, ctx);
  });
  for (const opId of catalogRows.keys()) {
    if (!ctx.seen.has(opId)) {
      failures.push(`catalog.md ${opId}: missing from schemas/registry.json`);
    }
  }
  return ctx.seen.size;
}
