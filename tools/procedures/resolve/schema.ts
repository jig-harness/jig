/**
 * Schema validators for procedure definitions (`procedure.yaml` or inline) and
 * consumer study configuration (`study.yaml` `procedures:` section).
 */
import { posix } from "node:path";
import { isMapping } from "../../../plugin/shared/config-layers.ts";
import { ok } from "../../../plugin/shared/outcome.ts";
import { ACCESS, type Access } from "../grants.ts";
import { COMMIT_ID } from "../history.ts";
import type { SanitizePolicy } from "../sanitize.ts";
import { normalizeRepository } from "../store/identity.ts";
import { validateDiscoveryBlock } from "./discovery.ts";
import {
  SCANNED_SOURCE_EXTENSIONS,
  validateRepoPathPattern,
  validateSafeRelativePath,
} from "./paths.ts";
import {
  checkAllowedKeys,
  parseDurationMs,
  parseParameterSpec,
  uniqueStringList,
} from "./schema-params.ts";
import {
  ALLOWLISTED_OVERRIDABLE_LEAVES,
  type CatalogPin,
  type EnabledProcedureEntry,
  type OverridableLeaf,
  type ParameterSpec,
  PILOT_CONTEXT_READERS,
  PILOT_OUTPUTS,
  PILOT_RUNTIMES,
  PILOT_TRIGGERS,
  type PilotOutput,
  type PilotRuntime,
  type PilotTrigger,
  PROCEDURE_VERSION,
  type ProcedureDefinition,
  type ResolveOutcome,
  resolveFailed,
  SUPPORTED_PROCEDURE_API,
  type StudyProceduresConfig,
} from "./types.ts";
import { parseStrictYaml } from "./yaml.ts";

export { parseDurationMs };

const QUALIFIED_NAME = /^[a-z0-9][a-z0-9-]*(?:\/[a-z0-9][a-z0-9-]*)+$/;
const IDENTIFIER = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PARAM_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const METRIC_NAME = /^[a-z][a-z0-9_.-]{0,63}$/;
const ALIAS_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const REPO_NAME = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)+$/i;

const ALLOWED_DEF_KEYS = new Set([
  "version",
  "name",
  "requires",
  "parameters",
  "overridable",
  "triggers",
  "selection",
  "context",
  "check",
  "agent",
  "access",
  "budget",
  "outputs",
  "outcomes",
  "discovery",
]);

const OVERRIDABLE_SET: ReadonlySet<string> = new Set(
  ALLOWLISTED_OVERRIDABLE_LEAVES,
);

function parseRequires(
  raw: unknown,
  location: string,
): ResolveOutcome<{ procedure_api: 1 }> {
  if (!isMapping(raw)) {
    return resolveFailed(
      "invalid-type",
      `requires in ${location} must be a mapping`,
      {
        field: "requires",
        location,
      },
    );
  }
  const keys = checkAllowedKeys(
    raw,
    new Set(["procedure_api"]),
    "requires",
    location,
  );
  if (!keys.ok) return keys;
  if (raw.procedure_api !== SUPPORTED_PROCEDURE_API) {
    return resolveFailed(
      "invalid-type",
      `requires.procedure_api in ${location} must be ${SUPPORTED_PROCEDURE_API}`,
      { field: "requires.procedure_api", location },
    );
  }
  return ok({ procedure_api: SUPPORTED_PROCEDURE_API });
}

function parseParametersMap(
  raw: unknown,
  location: string,
): ResolveOutcome<Record<string, ParameterSpec>> {
  if (raw === undefined) return ok({});
  if (!isMapping(raw)) {
    return resolveFailed(
      "invalid-type",
      `parameters in ${location} must be a mapping`,
      {
        field: "parameters",
        location,
      },
    );
  }
  const parameters: Record<string, ParameterSpec> = {};
  for (const [paramName, specRaw] of Object.entries(raw)) {
    if (!PARAM_NAME.test(paramName)) {
      return resolveFailed(
        "invalid-type",
        `parameters.${paramName} in ${location} is not a valid parameter name`,
        { field: `parameters.${paramName}`, location },
      );
    }
    const spec = parseParameterSpec(specRaw, paramName, location);
    if (!spec.ok) return spec;
    parameters[paramName] = spec.value;
  }
  return ok(parameters);
}

function parseOverridable(
  raw: unknown,
  location: string,
): ResolveOutcome<readonly OverridableLeaf[]> {
  if (raw === undefined) return ok([]);
  if (!Array.isArray(raw)) {
    return resolveFailed(
      "invalid-type",
      `overridable in ${location} must be a list of leaf field paths`,
      { field: "overridable", location },
    );
  }
  const out: OverridableLeaf[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const leaf = raw[i];
    if (typeof leaf !== "string" || leaf.length === 0) {
      return resolveFailed(
        "invalid-type",
        `overridable[${i}] in ${location} must be a field path string`,
        { field: `overridable[${i}]`, location },
      );
    }
    if (!OVERRIDABLE_SET.has(leaf)) {
      return resolveFailed(
        "undeclared-override",
        `overridable in ${location} cannot mark ${JSON.stringify(leaf)} as overridable`,
        { field: "overridable", location },
      );
    }
    if (seen.has(leaf)) {
      return resolveFailed(
        "duplicate-key",
        `overridable in ${location} repeats ${JSON.stringify(leaf)}`,
        { field: "overridable", location },
      );
    }
    seen.add(leaf);
    out.push(leaf as OverridableLeaf);
  }
  return ok(out);
}

function parseSelection(
  raw: unknown,
  parameters: Readonly<Record<string, ParameterSpec>>,
  location: string,
): ResolveOutcome<ProcedureDefinition["selection"]> {
  if (!isMapping(raw)) {
    return resolveFailed(
      "invalid-type",
      `selection in ${location} must be a mapping`,
      {
        field: "selection",
        location,
      },
    );
  }
  const keys = checkAllowedKeys(
    raw,
    new Set(["source", "paths", "paths_from"]),
    "selection",
    location,
  );
  if (!keys.ok) return keys;
  if (raw.source !== "changes") {
    return resolveFailed(
      "invalid-type",
      `selection.source in ${location} must be "changes"`,
      {
        field: "selection.source",
        location,
      },
    );
  }
  const hasPaths = raw.paths !== undefined;
  const hasPathsFrom = raw.paths_from !== undefined;
  if (hasPaths === hasPathsFrom) {
    return resolveFailed(
      "invalid-type",
      `selection in ${location} must set exactly one of paths or paths_from`,
      { field: "selection", location },
    );
  }
  if (hasPaths) {
    if (!Array.isArray(raw.paths) || raw.paths.length === 0) {
      return resolveFailed(
        "invalid-type",
        `selection.paths in ${location} must be a non-empty list of path patterns`,
        { field: "selection.paths", location },
      );
    }
    const paths: string[] = [];
    for (let i = 0; i < raw.paths.length; i++) {
      const pat = validateRepoPathPattern(
        raw.paths[i],
        `selection.paths[${i}]`,
        location,
      );
      if (!pat.ok) return pat;
      paths.push(pat.value);
    }
    return ok({ source: "changes", paths });
  }
  const ref = raw.paths_from;
  if (typeof ref !== "string" || parameters[ref]?.type !== "paths") {
    return resolveFailed(
      "invalid-type",
      `selection.paths_from in ${location} must name a declared paths parameter`,
      { field: "selection.paths_from", location },
    );
  }
  return ok({ source: "changes", paths_from: ref });
}

function parseCheck(
  raw: unknown,
  location: string,
): ResolveOutcome<ProcedureDefinition["check"]> {
  if (!isMapping(raw)) {
    return resolveFailed(
      "invalid-type",
      `check in ${location} must be a mapping`,
      {
        field: "check",
        location,
      },
    );
  }
  const keys = checkAllowedKeys(
    raw,
    new Set(["program", "runtime"]),
    "check",
    location,
  );
  if (!keys.ok) return keys;
  const program = validateSafeRelativePath(
    raw.program,
    "check.program",
    location,
  );
  if (!program.ok) return program;
  if (
    typeof raw.runtime !== "string" ||
    !(PILOT_RUNTIMES as readonly string[]).includes(raw.runtime)
  ) {
    return resolveFailed(
      "unauthorized",
      `check.runtime in ${location} must be one of ${PILOT_RUNTIMES.join(", ")}`,
      { field: "check.runtime", location },
    );
  }
  const ext = posix.extname(program.value).toLowerCase();
  if (!SCANNED_SOURCE_EXTENSIONS.has(ext)) {
    return resolveFailed(
      "invalid-type",
      `check.program in ${location} must use a supported JS/TS extension (${program.value})`,
      { field: "check.program", location },
    );
  }
  return ok({ program: program.value, runtime: raw.runtime as PilotRuntime });
}

function parseAgent(
  raw: unknown,
  location: string,
): ResolveOutcome<ProcedureDefinition["agent"]> {
  if (raw === undefined) return ok(null);
  if (!isMapping(raw)) {
    return resolveFailed(
      "invalid-type",
      `agent in ${location} must be a mapping`,
      {
        field: "agent",
        location,
      },
    );
  }
  const keys = checkAllowedKeys(
    raw,
    new Set(["profile", "instructions"]),
    "agent",
    location,
  );
  if (!keys.ok) return keys;
  if (typeof raw.profile !== "string" || !IDENTIFIER.test(raw.profile)) {
    return resolveFailed(
      "invalid-type",
      `agent.profile in ${location} must be a valid profile identifier`,
      { field: "agent.profile", location },
    );
  }
  const instructions = validateSafeRelativePath(
    raw.instructions,
    "agent.instructions",
    location,
  );
  if (!instructions.ok) return instructions;
  return ok({ profile: raw.profile, instructions: instructions.value });
}

function parseBudget(
  raw: unknown,
  location: string,
): ResolveOutcome<ProcedureDefinition["budget"]> {
  if (!isMapping(raw)) {
    return resolveFailed(
      "invalid-type",
      `budget in ${location} must be a mapping`,
      {
        field: "budget",
        location,
      },
    );
  }
  const keys = checkAllowedKeys(
    raw,
    new Set([
      "timeout",
      "check_timeout",
      "judge_timeout",
      "input_tokens",
      "output_tokens",
      "procedure_micros",
    ]),
    "budget",
    location,
  );
  if (!keys.ok) return keys;
  const timeoutMs = parseDurationMs(raw.timeout, "budget.timeout", location);
  if (!timeoutMs.ok) return timeoutMs;
  const out: ProcedureDefinition["budget"] = {
    timeout: (raw.timeout as string).trim(),
    timeoutMs: timeoutMs.value,
  };
  if (raw.check_timeout !== undefined) {
    const ms = parseDurationMs(
      raw.check_timeout,
      "budget.check_timeout",
      location,
    );
    if (!ms.ok) return ms;
    out.checkTimeoutMs = ms.value;
  }
  if (raw.judge_timeout !== undefined) {
    const ms = parseDurationMs(
      raw.judge_timeout,
      "budget.judge_timeout",
      location,
    );
    if (!ms.ok) return ms;
    out.judgeTimeoutMs = ms.value;
  }
  for (const [key, prop] of [
    ["input_tokens", "inputTokens"],
    ["output_tokens", "outputTokens"],
    ["procedure_micros", "procedureMicros"],
  ] as const) {
    const val = raw[key];
    if (val === undefined) continue;
    if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 1) {
      return resolveFailed(
        "invalid-type",
        `budget.${key} in ${location} must be a positive integer`,
        { field: `budget.${key}`, location },
      );
    }
    out[prop] = val;
  }
  return ok(out);
}

function parseOutcomes(
  raw: unknown,
  location: string,
): ResolveOutcome<{ metric: string }> {
  if (!isMapping(raw)) {
    return resolveFailed(
      "invalid-type",
      `outcomes in ${location} must be a mapping`,
      {
        field: "outcomes",
        location,
      },
    );
  }
  const keys = checkAllowedKeys(raw, new Set(["metric"]), "outcomes", location);
  if (!keys.ok) return keys;
  if (typeof raw.metric !== "string" || !METRIC_NAME.test(raw.metric)) {
    return resolveFailed(
      "invalid-type",
      `outcomes.metric in ${location} must be a valid metric identifier`,
      { field: "outcomes.metric", location },
    );
  }
  return ok({ metric: raw.metric });
}

export interface ValidateDefinitionOptions {
  allowedReaders?: readonly string[] | undefined;
  expectedName?: string | undefined;
  forbidCatalogFields?: boolean | undefined;
  sanitizePolicy?: SanitizePolicy | undefined;
}

function parseDefinitionHeader(
  raw: unknown,
  location: string,
  options: ValidateDefinitionOptions,
): ResolveOutcome<{
  raw: Record<string, unknown>;
  name: string;
  requires: { procedure_api: 1 };
}> {
  if (!isMapping(raw)) {
    return resolveFailed(
      "invalid-type",
      `${location} must be a procedure definition mapping`,
      { location },
    );
  }
  const keys = checkAllowedKeys(
    raw,
    ALLOWED_DEF_KEYS,
    "",
    location,
    options.forbidCatalogFields ?? true,
  );
  if (!keys.ok) return keys;
  if (raw.version !== PROCEDURE_VERSION) {
    return resolveFailed(
      "invalid-type",
      `version in ${location} must be ${PROCEDURE_VERSION}`,
      { field: "version", location },
    );
  }
  if (
    typeof raw.name !== "string" ||
    !QUALIFIED_NAME.test(raw.name) ||
    raw.name.length > 128
  ) {
    return resolveFailed(
      "invalid-type",
      `name in ${location} must be a qualified procedure name (e.g. "ci/efficiency")`,
      { field: "name", location },
    );
  }
  if (options.expectedName !== undefined && raw.name !== options.expectedName) {
    return resolveFailed(
      "invalid-type",
      `name in ${location} is ${JSON.stringify(raw.name)}, expected ${JSON.stringify(options.expectedName)}`,
      { field: "name", location },
    );
  }
  const requires = parseRequires(raw.requires, location);
  if (!requires.ok) return requires;
  return ok({ raw, name: raw.name, requires: requires.value });
}

function parseExecutionFields(
  raw: Record<string, unknown>,
  location: string,
  options: ValidateDefinitionOptions,
): ResolveOutcome<
  Pick<
    ProcedureDefinition,
    | "check"
    | "agent"
    | "access"
    | "budget"
    | "outputs"
    | "outcomes"
    | "discovery"
  >
> {
  const check = parseCheck(raw.check, location);
  if (!check.ok) return check;
  const agent = parseAgent(raw.agent, location);
  if (!agent.ok) return agent;
  const access = uniqueStringList<Access>(
    raw.access,
    ACCESS,
    "access",
    location,
    true,
  );
  if (!access.ok) return access;
  const budget = parseBudget(raw.budget, location);
  if (!budget.ok) return budget;
  const outputs = uniqueStringList<PilotOutput>(
    raw.outputs,
    PILOT_OUTPUTS,
    "outputs",
    location,
    true,
  );
  if (!outputs.ok) return outputs;
  const outcomes = parseOutcomes(raw.outcomes, location);
  if (!outcomes.ok) return outcomes;
  const discovery =
    raw.discovery === undefined
      ? ok(null)
      : validateDiscoveryBlock(raw.discovery, location, options.sanitizePolicy);
  if (!discovery.ok) return discovery;
  return ok({
    check: check.value,
    agent: agent.value,
    access: access.value,
    budget: budget.value,
    outputs: outputs.value,
    outcomes: outcomes.value,
    discovery: discovery.value,
  });
}

/** Validate a procedure definition object (from `procedure.yaml` or inline in `study.yaml`). */
export function validateProcedureDefinition(
  raw: unknown,
  location: string,
  options: ValidateDefinitionOptions = {},
): ResolveOutcome<ProcedureDefinition> {
  const header = parseDefinitionHeader(raw, location, options);
  if (!header.ok) return header;
  const obj = header.value.raw;

  const parameters = parseParametersMap(obj.parameters, location);
  if (!parameters.ok) return parameters;
  const overridable = parseOverridable(obj.overridable, location);
  if (!overridable.ok) return overridable;
  const triggers = uniqueStringList<PilotTrigger>(
    obj.triggers,
    PILOT_TRIGGERS,
    "triggers",
    location,
    false,
  );
  if (!triggers.ok) return triggers;
  const selection = parseSelection(obj.selection, parameters.value, location);
  if (!selection.ok) return selection;
  const context = uniqueStringList<string>(
    obj.context,
    options.allowedReaders ?? PILOT_CONTEXT_READERS,
    "context",
    location,
    true,
  );
  if (!context.ok) return context;
  const exec = parseExecutionFields(obj, location, options);
  if (!exec.ok) return exec;

  return ok({
    version: PROCEDURE_VERSION,
    name: header.value.name,
    requires: header.value.requires,
    parameters: parameters.value,
    overridable: overridable.value,
    triggers: triggers.value,
    selection: selection.value,
    context: context.value,
    ...exec.value,
  });
}

function parseUsesReference(
  raw: unknown,
  field: string,
  location: string,
): ResolveOutcome<{ alias: string; name: string; raw: string }> {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 192) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be "<alias>/<qualified-name>"`,
      { field, location },
    );
  }
  if (
    raw.startsWith("/") ||
    raw.includes("..") ||
    raw.includes("\\") ||
    raw.includes("\0")
  ) {
    return resolveFailed(
      "path-escape",
      `${field} in ${location} contains invalid path characters`,
      { field, location },
    );
  }
  const slash = raw.indexOf("/");
  const alias = slash > 0 ? raw.slice(0, slash) : "";
  const name = slash > 0 ? raw.slice(slash + 1) : "";
  if (!ALIAS_NAME.test(alias) || !QUALIFIED_NAME.test(name)) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} is not a valid "<alias>/<qualified-name>" reference`,
      { field, location },
    );
  }
  return ok({ alias, name, raw });
}

function parseCatalogPins(
  raw: unknown,
  location: string,
): ResolveOutcome<ReadonlyMap<string, CatalogPin>> {
  const catalogs = new Map<string, CatalogPin>();
  if (raw === undefined) return ok(catalogs);
  if (!isMapping(raw)) {
    return resolveFailed(
      "invalid-type",
      `procedures.catalogs in ${location} must be a mapping`,
      {
        field: "procedures.catalogs",
        location,
      },
    );
  }
  for (const [alias, entry] of Object.entries(raw)) {
    const field = `procedures.catalogs.${alias}`;
    if (!ALIAS_NAME.test(alias)) {
      return resolveFailed(
        "invalid-type",
        `${field} in ${location} is not a valid catalog alias`,
        {
          field,
          location,
        },
      );
    }
    if (!isMapping(entry)) {
      return resolveFailed(
        "invalid-type",
        `${field} in ${location} must be a mapping with repository and revision`,
        { field, location },
      );
    }
    const keys = checkAllowedKeys(
      entry,
      new Set(["repository", "revision"]),
      field,
      location,
    );
    if (!keys.ok) return keys;
    if (
      typeof entry.repository !== "string" ||
      !REPO_NAME.test(entry.repository.trim())
    ) {
      return resolveFailed(
        "invalid-type",
        `${field}.repository in ${location} must be a canonical repository identity`,
        { field: `${field}.repository`, location },
      );
    }
    if (typeof entry.revision !== "string" || !COMMIT_ID.test(entry.revision)) {
      return resolveFailed(
        "missing-pin",
        `${field}.revision in ${location} must be a full lowercase immutable commit SHA`,
        { field: `${field}.revision`, location },
      );
    }
    catalogs.set(alias, {
      alias,
      repository: normalizeRepository(entry.repository),
      revision: entry.revision,
    });
  }
  return ok(catalogs);
}

function parseOptionalMapping(
  raw: unknown,
  field: string,
  location: string,
): ResolveOutcome<Record<string, unknown>> {
  if (raw === undefined) return ok({});
  if (!isMapping(raw)) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be a mapping`,
      {
        field,
        location,
      },
    );
  }
  return ok(raw);
}

function parseEnabledEntry(
  item: unknown,
  index: number,
  catalogs: ReadonlyMap<string, CatalogPin>,
  seenIds: Set<string>,
  location: string,
  options: {
    allowedReaders?: readonly string[] | undefined;
    sanitizePolicy?: SanitizePolicy | undefined;
  },
): ResolveOutcome<EnabledProcedureEntry> {
  const field = `procedures.enabled[${index}]`;
  if (!isMapping(item)) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must be a mapping`,
      {
        field,
        location,
      },
    );
  }
  const keys = checkAllowedKeys(
    item,
    new Set(["id", "uses", "definition", "with", "overrides"]),
    field,
    location,
  );
  if (!keys.ok) return keys;
  if (typeof item.id !== "string" || !IDENTIFIER.test(item.id)) {
    return resolveFailed(
      "invalid-type",
      `${field}.id in ${location} must be a valid stable instance identifier`,
      { field: `${field}.id`, location },
    );
  }
  if (seenIds.has(item.id)) {
    return resolveFailed(
      "duplicate-key",
      `${field}.id in ${location} repeats instance id ${JSON.stringify(item.id)}`,
      { field: `${field}.id`, location },
    );
  }
  seenIds.add(item.id);

  const hasUses = item.uses !== undefined;
  const hasDef = item.definition !== undefined;
  if (hasUses === hasDef) {
    return resolveFailed(
      "invalid-type",
      `${field} in ${location} must set exactly one of uses or definition`,
      { field, location },
    );
  }

  const withMap = parseOptionalMapping(item.with, `${field}.with`, location);
  if (!withMap.ok) return withMap;
  const overridesMap = parseOptionalMapping(
    item.overrides,
    `${field}.overrides`,
    location,
  );
  if (!overridesMap.ok) return overridesMap;

  if (hasUses) {
    const uses = parseUsesReference(item.uses, `${field}.uses`, location);
    if (!uses.ok) return uses;
    if (!catalogs.has(uses.value.alias)) {
      return resolveFailed(
        "missing-pin",
        `${field}.uses in ${location} references undeclared catalog alias ${JSON.stringify(uses.value.alias)}`,
        { field: `${field}.uses`, location },
      );
    }
    return ok({
      id: item.id,
      uses: uses.value,
      with: withMap.value,
      overrides: overridesMap.value,
    });
  }

  const validated = validateProcedureDefinition(
    item.definition,
    `${location}#${item.id}`,
    {
      allowedReaders: options.allowedReaders,
      forbidCatalogFields: true,
      sanitizePolicy: options.sanitizePolicy,
    },
  );
  if (!validated.ok) return validated;
  return ok({
    id: item.id,
    definition: validated.value,
    rawDefinition: item.definition,
    with: withMap.value,
    overrides: overridesMap.value,
  });
}

/** Parse and validate the `procedures` section of a trusted `study.yaml`. */
export function parseStudyProcedures(
  yamlText: string,
  location: string,
  options: {
    allowedReaders?: readonly string[] | undefined;
    sanitizePolicy?: SanitizePolicy | undefined;
  } = {},
): ResolveOutcome<StudyProceduresConfig> {
  const parsed = parseStrictYaml(yamlText, location);
  if (!parsed.ok) return parsed;
  if (!isMapping(parsed.value)) {
    return resolveFailed("invalid-type", `${location} must be a YAML mapping`, {
      location,
    });
  }
  const procRaw = parsed.value.procedures;
  if (!isMapping(procRaw)) {
    return resolveFailed(
      "invalid-type",
      `procedures in ${location} must be a mapping`,
      {
        field: "procedures",
        location,
      },
    );
  }
  const procKeys = checkAllowedKeys(
    procRaw,
    new Set(["catalogs", "enabled"]),
    "procedures",
    location,
  );
  if (!procKeys.ok) return procKeys;

  const catalogs = parseCatalogPins(procRaw.catalogs, location);
  if (!catalogs.ok) return catalogs;
  if (!Array.isArray(procRaw.enabled) || procRaw.enabled.length === 0) {
    return resolveFailed(
      "invalid-type",
      `procedures.enabled in ${location} must be a non-empty list`,
      { field: "procedures.enabled", location },
    );
  }

  const seenIds = new Set<string>();
  const enabled: EnabledProcedureEntry[] = [];
  for (let i = 0; i < procRaw.enabled.length; i++) {
    const entry = parseEnabledEntry(
      procRaw.enabled[i],
      i,
      catalogs.value,
      seenIds,
      location,
      options,
    );
    if (!entry.ok) return entry;
    enabled.push(entry.value);
  }
  return ok({ catalogs: catalogs.value, enabled });
}
