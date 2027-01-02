// Scope: parses and validates `packages/protocol/compatibility/declared-additions.json`.
import { existsSync, readFileSync } from "node:fs";
import { isRecord } from "../../../lib/record.ts";
import type {
  AdditionGate,
  ContractSnapshot,
  DeclaredAddition,
  PrimitiveValue,
  VariantDiscriminator,
} from "./types.ts";

const TOP_KEYS = new Set(["$comment", "version", "additions"]);
const ENTRY_KEYS = new Set([
  "route",
  "version",
  "message",
  "path",
  "change",
  "value",
  "discriminator",
  "gate",
  "reason",
]);

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isPrimitive(value: unknown): value is PrimitiveValue {
  return (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  );
}

function parseCapabilityGate(
  raw: Record<string, unknown>,
  label: string,
  errors: string[],
): AdditionGate | undefined {
  if (Object.keys(raw).some((k) => k !== "kind" && k !== "name")) {
    errors.push(`${label}.gate has unknown fields`);
  }
  if (!isNonEmptyString(raw.name)) {
    errors.push(`${label}.gate.name must be a non-empty string`);
    return undefined;
  }
  return { kind: "capability", name: raw.name };
}

function parseVersionGate(
  raw: Record<string, unknown>,
  label: string,
  errors: string[],
): AdditionGate | undefined {
  if (Object.keys(raw).some((k) => k !== "kind" && k !== "version")) {
    errors.push(`${label}.gate has unknown fields`);
  }
  if (
    typeof raw.version !== "number" ||
    !Number.isInteger(raw.version) ||
    raw.version < 1
  ) {
    errors.push(`${label}.gate.version must be a positive integer`);
    return undefined;
  }
  return { kind: "version", version: raw.version };
}

function parseHeaderGate(
  raw: Record<string, unknown>,
  label: string,
  errors: string[],
): AdditionGate | undefined {
  if (
    Object.keys(raw).some((k) => k !== "kind" && k !== "name" && k !== "value")
  ) {
    errors.push(`${label}.gate has unknown fields`);
  }
  if (!isNonEmptyString(raw.name)) {
    errors.push(`${label}.gate.name must be a non-empty string`);
    return undefined;
  }
  if (raw.value !== undefined && !isNonEmptyString(raw.value)) {
    errors.push(`${label}.gate.value must be a non-empty string`);
    return undefined;
  }
  return raw.value === undefined
    ? { kind: "header", name: raw.name }
    : { kind: "header", name: raw.name, value: raw.value };
}

function parseGate(
  raw: unknown,
  label: string,
  errors: string[],
): AdditionGate | undefined {
  if (!isRecord(raw)) {
    errors.push(`${label}.gate must be an object`);
    return undefined;
  }
  if (raw.kind === "capability") return parseCapabilityGate(raw, label, errors);
  if (raw.kind === "version") return parseVersionGate(raw, label, errors);
  if (raw.kind === "header") return parseHeaderGate(raw, label, errors);
  errors.push(
    `${label}.gate.kind must be "capability", "version", or "header"`,
  );
  return undefined;
}

function checkGateExistsInCurrent(
  gate: AdditionGate,
  route: string,
  current: ContractSnapshot,
  label: string,
  errors: string[],
): boolean {
  if (gate.kind === "capability") {
    if (!current.gates.capabilities.includes(gate.name)) {
      errors.push(
        `${label}.gate: capability "${gate.name}" is not declared in the current contract`,
      );
      return false;
    }
    return true;
  }
  if (gate.kind === "version") {
    const versions = current.gates.versions[route] ?? [];
    if (!versions.includes(gate.version)) {
      errors.push(
        `${label}.gate: route "${route}" has no version ${gate.version} in the current contract`,
      );
      return false;
    }
    return true;
  }
  if (!current.gates.headers.includes(gate.name.toLowerCase())) {
    errors.push(
      `${label}.gate: opt-in header "${gate.name}" is not declared in the current contract`,
    );
    return false;
  }
  return true;
}

function parseDiscriminator(
  raw: unknown,
  label: string,
  errors: string[],
): VariantDiscriminator | undefined {
  if (!isRecord(raw)) {
    errors.push(`${label}.discriminator must be an object`);
    return undefined;
  }
  if (Object.keys(raw).some((k) => k !== "field" && k !== "value")) {
    errors.push(`${label}.discriminator has unknown fields`);
  }
  if (!isNonEmptyString(raw.field)) {
    errors.push(`${label}.discriminator.field must be a non-empty string`);
    return undefined;
  }
  if (!isPrimitive(raw.value)) {
    errors.push(`${label}.discriminator.value must be a primitive JSON value`);
    return undefined;
  }
  return { field: raw.field, value: raw.value };
}

interface EntryHeader {
  readonly route: string;
  readonly version: number;
  readonly message: string;
  readonly path: string;
  readonly gate: AdditionGate;
  readonly reason: string;
}

function isPositiveInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

function parseHeaderFields(
  raw: Record<string, unknown>,
  label: string,
  errors: string[],
): Omit<EntryHeader, "gate"> | undefined {
  const { route, version, message, path, reason } = raw;
  if (!isNonEmptyString(route)) {
    errors.push(`${label}.route must be a non-empty string`);
    return undefined;
  }
  if (!isPositiveInt(version)) {
    errors.push(`${label}.version must be a positive integer`);
    return undefined;
  }
  if (!isNonEmptyString(message)) {
    errors.push(`${label}.message must be a non-empty string`);
    return undefined;
  }
  if (!isNonEmptyString(path) || !path.startsWith("$")) {
    errors.push(`${label}.path must start with "$"`);
    return undefined;
  }
  if (!isNonEmptyString(reason)) {
    errors.push(`${label}.reason must be a non-empty string`);
    return undefined;
  }
  return { route, version, message, path, reason };
}

function verifyTargetMessage(
  route: string,
  version: number,
  message: string,
  current: ContractSnapshot,
  label: string,
  errors: string[],
): boolean {
  const routeKey = `${route}@v${version}`;
  const targetRoute = current.routes[routeKey];
  if (targetRoute === undefined) {
    errors.push(
      `${label}: route "${routeKey}" does not exist in the current machine contract`,
    );
    return false;
  }
  const hubMessages = [...targetRoute.replies, ...targetRoute.deliveries];
  if (!hubMessages.some((m) => m.kind === message)) {
    errors.push(
      `${label}: route "${routeKey}" has no hub-to-machine reply or delivery with kind "${message}"`,
    );
    return false;
  }
  return true;
}

function parseEntryHeader(
  raw: Record<string, unknown>,
  label: string,
  current: ContractSnapshot,
  errors: string[],
): EntryHeader | undefined {
  const fields = parseHeaderFields(raw, label, errors);
  if (fields === undefined) return undefined;
  const gate = parseGate(raw.gate, label, errors);
  if (gate === undefined) return undefined;
  if (
    !verifyTargetMessage(
      fields.route,
      fields.version,
      fields.message,
      current,
      label,
      errors,
    )
  ) {
    return undefined;
  }
  if (!checkGateExistsInCurrent(gate, fields.route, current, label, errors)) {
    return undefined;
  }
  return { ...fields, gate };
}

function parseFieldChange(
  raw: Record<string, unknown>,
  header: EntryHeader,
  label: string,
  errors: string[],
): DeclaredAddition {
  if (raw.value !== undefined || raw.discriminator !== undefined) {
    errors.push(`${label}: change "field" must not set value or discriminator`);
  }
  return { ...header, change: "field" };
}

function parseValueChange(
  raw: Record<string, unknown>,
  header: EntryHeader,
  label: string,
  errors: string[],
): DeclaredAddition | undefined {
  if (raw.discriminator !== undefined) {
    errors.push(`${label}: change "value" must not set discriminator`);
  }
  if (!isPrimitive(raw.value)) {
    errors.push(`${label}.value must be a primitive JSON value`);
    return undefined;
  }
  return { ...header, change: "value", value: raw.value };
}

function parseVariantChange(
  raw: Record<string, unknown>,
  header: EntryHeader,
  label: string,
  errors: string[],
): DeclaredAddition | undefined {
  if (raw.value !== undefined) {
    errors.push(`${label}: change "variant" must not set value`);
  }
  const discriminator = parseDiscriminator(raw.discriminator, label, errors);
  return discriminator === undefined
    ? undefined
    : { ...header, change: "variant", discriminator };
}

function parseChangeDetails(
  raw: Record<string, unknown>,
  header: EntryHeader,
  label: string,
  errors: string[],
): DeclaredAddition | undefined {
  if (raw.change === "field")
    return parseFieldChange(raw, header, label, errors);
  if (raw.change === "value")
    return parseValueChange(raw, header, label, errors);
  if (raw.change === "variant") {
    return parseVariantChange(raw, header, label, errors);
  }
  errors.push(`${label}.change must be "field", "value", or "variant"`);
  return undefined;
}

function parseEntry(
  raw: unknown,
  index: number,
  current: ContractSnapshot,
  errors: string[],
): DeclaredAddition | undefined {
  const label = `additions[${index}]`;
  if (!isRecord(raw)) {
    errors.push(`${label}: entry must be an object`);
    return undefined;
  }
  for (const key of Object.keys(raw)) {
    if (!ENTRY_KEYS.has(key)) errors.push(`${label}: unknown field "${key}"`);
  }
  const header = parseEntryHeader(raw, label, current, errors);
  return header === undefined
    ? undefined
    : parseChangeDetails(raw, header, label, errors);
}

export function declarationKey(d: DeclaredAddition): string {
  const detail =
    d.change === "field"
      ? ""
      : d.change === "value"
        ? JSON.stringify(d.value)
        : `${d.discriminator.field}=${JSON.stringify(d.discriminator.value)}`;
  return `${d.route}@v${d.version}|${d.message}|${d.path}|${d.change}|${detail}`;
}

export function parseDeclarations(
  raw: unknown,
  current: ContractSnapshot,
): { additions: DeclaredAddition[]; errors: string[] } {
  const errors: string[] = [];
  if (!isRecord(raw)) {
    return {
      additions: [],
      errors: ["declared-additions.json must be a JSON object"],
    };
  }
  for (const key of Object.keys(raw)) {
    if (!TOP_KEYS.has(key))
      errors.push(`declared-additions.json: unknown field "${key}"`);
  }
  if (raw.version !== 1) {
    errors.push("declared-additions.json: version must be 1");
  }
  if (!Array.isArray(raw.additions)) {
    errors.push("declared-additions.json: additions must be an array");
    return { additions: [], errors };
  }
  const additions: DeclaredAddition[] = [];
  const seen = new Set<string>();
  raw.additions.forEach((entry, index) => {
    const parsed = parseEntry(entry, index, current, errors);
    if (parsed === undefined) return;
    const key = declarationKey(parsed);
    if (seen.has(key)) {
      errors.push(`additions[${index}]: duplicate declaration for ${key}`);
      return;
    }
    seen.add(key);
    additions.push(parsed);
  });
  return { additions, errors };
}

export function loadDeclarations(
  filePath: string,
  current: ContractSnapshot,
): { additions: DeclaredAddition[]; errors: string[] } {
  if (!existsSync(filePath)) {
    return {
      additions: [],
      errors: [`declared additions file not found: ${filePath}`],
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (error) {
    return {
      additions: [],
      errors: [
        `declared-additions.json: invalid JSON: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  return parseDeclarations(parsed, current);
}
