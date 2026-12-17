/**
 * End-to-end resolution of inline and pinned catalog procedures
 * ([ADR-0032](../../../docs/adr/ADR-0032-procedure-permissions.md),
 * [pilot protocol](../../../docs/procedure-pilot.md)).
 */
import { dirname, resolve } from "node:path";
import { byCodeUnit } from "../../../plugin/dispatch/lib/progress-review-digest.ts";
import { ok } from "../../../plugin/shared/outcome.ts";
import { canonicalJson, digestOf, sha256 } from "../canonical.ts";
import type { StagedFile } from "../contract.ts";
import { normalizeRepository } from "../store/identity.ts";
import {
  collectProgramAssets,
  loadCatalogDefinition,
  openCatalogBundle,
  openInlineDirectory,
  type PackageReader,
} from "./bundle.ts";
import {
  checkSourceAuthorization,
  enforceRequestedCeilings,
  evaluateCapabilities,
  requestedLimitsOf,
  resolveCeilings,
  toProcedureInstance,
} from "./capabilities.ts";
import { verifyDiscoveryAssets } from "./discovery.ts";
import { applyOverrides, bindParameters } from "./parameters.ts";
import { readRegularFileNoFollow } from "./paths.ts";
import { parseStudyProcedures } from "./schema.ts";
import type {
  AssetDiff,
  CatalogPin,
  EnabledProcedureEntry,
  ExecutableSettings,
  HostPolicy,
  LocalCatalogSource,
  ProcedureDefinition,
  ProcedureProvenance,
  RecordedAsset,
  ResolvedProcedure,
  ResolveOutcome,
  UpgradeComparison,
  ValidatedDiscovery,
} from "./types.ts";
import { resolveFailed } from "./types.ts";
import { MAX_YAML_BYTES } from "./yaml.ts";

export { toProcedureInstance };

export interface ResolveStudyInput {
  repository: string;
  studyFile: string;
  catalogs?: readonly LocalCatalogSource[] | undefined;
  policy?: HostPolicy | undefined;
  enforceCeilings?: boolean | undefined;
  instanceId?: string | undefined;
}

function resolveSelectionPaths(
  def: ProcedureDefinition,
  boundParameters: Readonly<Record<string, unknown>>,
): ResolveOutcome<{ paths: readonly string[]; pathsFrom: string | null }> {
  if ("paths_from" in def.selection) {
    const pathsFrom = def.selection.paths_from;
    const val = boundParameters[pathsFrom];
    if (
      !Array.isArray(val) ||
      val.length === 0 ||
      val.some((item) => typeof item !== "string")
    ) {
      return resolveFailed(
        "invalid-type",
        `selection.paths_from (${pathsFrom}) must resolve to a non-empty list of paths`,
      );
    }
    return ok({ paths: [...val], pathsFrom });
  }
  const paths = [...def.selection.paths];
  if (paths.length === 0) {
    return resolveFailed(
      "invalid-type",
      "selection.paths must be a non-empty list of paths",
    );
  }
  return ok({ paths, pathsFrom: null });
}

/** The executable settings of `def`, with `selection` and bound `parameters`. */
export function settingsOfProcedure(
  def: ProcedureDefinition,
  selection: { source: "changes"; paths: readonly string[] },
  parameters: Readonly<Record<string, unknown>>,
): ExecutableSettings {
  return {
    version: def.version,
    name: def.name,
    requires: { procedure_api: def.requires.procedure_api },
    triggers: [...def.triggers].sort(byCodeUnit),
    selection,
    context: [...def.context].sort(byCodeUnit),
    check: { runtime: def.check.runtime },
    agent: def.agent === null ? null : { profile: def.agent.profile },
    access: [...def.access].sort(byCodeUnit),
    budget: {
      timeoutMs: def.budget.timeoutMs,
      checkTimeoutMs: def.budget.checkTimeoutMs ?? def.budget.timeoutMs,
      judgeTimeoutMs: def.budget.judgeTimeoutMs ?? def.budget.timeoutMs,
      inputTokens: def.budget.inputTokens ?? null,
      outputTokens: def.budget.outputTokens ?? null,
      procedureMicros: def.budget.procedureMicros ?? null,
    },
    outputs: [...def.outputs].sort(byCodeUnit),
    outcomes: { metric: def.outcomes.metric },
    parameters,
  };
}

function buildExecutableSettings(
  def: ProcedureDefinition,
  boundParameters: Readonly<Record<string, unknown>>,
): ResolveOutcome<ExecutableSettings> {
  const selection = resolveSelectionPaths(def, boundParameters);
  if (!selection.ok) return selection;
  const { paths, pathsFrom } = selection.value;

  const extraParams: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(boundParameters)) {
    if (k !== pathsFrom) extraParams[k] = structuredClone(v);
  }

  return ok(
    settingsOfProcedure(
      def,
      { source: def.selection.source, paths },
      extraParams,
    ),
  );
}

/** A catalog source's canonical repository, location and host authorization. */
export function authorizedCatalogSource(input: {
  catalogRepository: string;
  revision: string;
  qualifiedName: string;
  policy?: HostPolicy | undefined;
}): ResolveOutcome<{ catalogRepo: string; location: string }> {
  const catalogRepo = normalizeRepository(input.catalogRepository);
  const location = `${catalogRepo}@${input.revision || "<unpinned>"}:${input.qualifiedName}`;
  const auth = checkSourceAuthorization(
    catalogRepo,
    input.revision,
    input.policy,
    location,
  );
  if (!auth.ok) return auth;
  return ok({ catalogRepo, location });
}

async function collectAllAssets(
  def: ProcedureDefinition,
  reader: PackageReader,
  baseAssets: readonly RecordedAsset[],
  location: string,
): Promise<
  ResolveOutcome<{
    programFiles: readonly [StagedFile, ...StagedFile[]];
    instructionsFile: StagedFile | null;
    discovery: ValidatedDiscovery | null;
    recordedAssets: readonly RecordedAsset[];
  }>
> {
  const programAssets = await collectProgramAssets(
    reader,
    def.check.program,
    location,
  );
  if (!programAssets.ok) return programAssets;

  const programFiles: [StagedFile, ...StagedFile[]] = [
    {
      path: programAssets.value.entry.path,
      bytes: programAssets.value.entry.bytes,
      sha256: programAssets.value.entry.sha256,
    },
    ...programAssets.value.imports.map((file) => ({
      path: file.path,
      bytes: file.bytes,
      sha256: file.sha256,
    })),
  ];

  const recorded: RecordedAsset[] = [
    ...baseAssets,
    {
      path: programAssets.value.entry.path,
      sha256: programAssets.value.entry.sha256,
      role: "check-program",
      bytes: programAssets.value.entry.bytes.byteLength,
    },
    ...programAssets.value.imports.map((imp) => ({
      path: imp.path,
      sha256: imp.sha256,
      role: "check-import" as const,
      bytes: imp.bytes.byteLength,
    })),
  ];

  let instructionsFile: StagedFile | null = null;
  if (def.agent !== null) {
    const prompt = await reader.readFile(
      def.agent.instructions,
      "agent.instructions",
    );
    if (!prompt.ok) return prompt;
    instructionsFile = {
      path: prompt.value.path,
      bytes: prompt.value.bytes,
      sha256: prompt.value.sha256,
    };
    recorded.push({
      path: prompt.value.path,
      sha256: prompt.value.sha256,
      role: "prompt",
      bytes: prompt.value.bytes.byteLength,
    });
  }

  let discovery: ValidatedDiscovery | null = null;
  if (def.discovery !== null) {
    const verified = await verifyDiscoveryAssets(
      def.discovery,
      reader,
      location,
    );
    if (!verified.ok) return verified;
    discovery = verified.value.discovery;
    recorded.push({
      path: discovery.docs,
      sha256: discovery.docsDigest,
      role: "discovery-docs",
      bytes: verified.value.docsBytes,
    });
    if (
      discovery.example !== undefined &&
      discovery.exampleDigest !== null &&
      verified.value.exampleBytes !== null
    ) {
      recorded.push({
        path: discovery.example,
        sha256: discovery.exampleDigest,
        role: "discovery-example",
        bytes: verified.value.exampleBytes,
      });
    }
  }

  recorded.sort((a, b) => byCodeUnit(a.path, b.path));
  return ok({
    programFiles,
    instructionsFile,
    discovery,
    recordedAssets: recorded,
  });
}

interface AssembleInput {
  repository: string;
  instanceId: string;
  origin: "inline" | "catalog";
  source: string;
  alias: string | null;
  revision: string | null;
  treeId: string | null;
  definitionPath: string;
  definitionDigest: string;
  definitionBytes: number;
  catalogAsset?: RecordedAsset | undefined;
  baseDefinition: ProcedureDefinition;
  rawDefinition: Record<string, unknown>;
  suppliedWith: Readonly<Record<string, unknown>>;
  suppliedOverrides: Readonly<Record<string, unknown>>;
  reader: PackageReader;
  policy?: HostPolicy | undefined;
  enforceCeilings: boolean;
  location: string;
}

async function assembleResolved(
  input: AssembleInput,
): Promise<ResolveOutcome<ResolvedProcedure>> {
  const ceilings = resolveCeilings(input.policy, input.location);
  if (!ceilings.ok) return ceilings;

  const effectiveDef = applyOverrides(
    input.baseDefinition,
    input.rawDefinition,
    input.suppliedOverrides,
    input.location,
    {
      allowedReaders: input.policy?.allowedReaders,
      sanitizePolicy: input.policy?.sanitizePolicy,
    },
  );
  if (!effectiveDef.ok) return effectiveDef;

  const boundParams = bindParameters(
    effectiveDef.value.parameters,
    input.suppliedWith,
    input.location,
  );
  if (!boundParams.ok) return boundParams;

  const settings = buildExecutableSettings(
    effectiveDef.value,
    boundParams.value,
  );
  if (!settings.ok) return settings;

  if (input.enforceCeilings) {
    const check = enforceRequestedCeilings(
      requestedLimitsOf(settings.value),
      ceilings.value,
      input.location,
    );
    if (!check.ok) return check;
  }

  const baseAssets: RecordedAsset[] = [
    ...(input.catalogAsset === undefined ? [] : [input.catalogAsset]),
    {
      path: input.definitionPath,
      sha256: input.definitionDigest,
      role: "definition",
      bytes: input.definitionBytes,
    },
  ];
  const collected = await collectAllAssets(
    effectiveDef.value,
    input.reader,
    baseAssets,
    input.location,
  );
  if (!collected.ok) return collected;

  const { programFiles, instructionsFile, discovery, recordedAssets } =
    collected.value;
  const settingsDigest = digestOf(settings.value);
  const executableInputsDigest = digestOf({
    version: 1,
    settingsDigest,
    program: programFiles.map((f) => ({ path: f.path, sha256: f.sha256 })),
    instructions:
      instructionsFile === null
        ? null
        : { path: instructionsFile.path, sha256: instructionsFile.sha256 },
  });

  // Exclude consumer-local `alias` from `sourceDigest` so two consumers pinning the same bundle share source provenance.
  const provenanceDigestInput = {
    origin: input.origin,
    source: input.source,
    qualifiedName: effectiveDef.value.name,
    revision: input.revision,
    treeId: input.treeId,
    definitionPath: input.definitionPath,
    definitionDigest: input.definitionDigest,
    assets: recordedAssets,
  };
  const provenance: ProcedureProvenance = {
    ...provenanceDigestInput,
    alias: input.alias,
    sourceDigest: digestOf(provenanceDigestInput),
  };

  const repo = normalizeRepository(input.repository);
  const capabilities = evaluateCapabilities({
    repository: repo,
    instanceId: input.instanceId,
    settings: settings.value,
    policy: input.policy,
    ceilings: ceilings.value,
  });

  return ok({
    id: input.instanceId,
    repository: repo,
    requested: {
      supplied: {
        with: structuredClone(input.suppliedWith),
        overrides: structuredClone(input.suppliedOverrides),
      },
      executableSettings: settings.value,
      settingsDigest,
      executableInputsDigest,
    },
    capabilities,
    provenance,
    executableAssets: { program: programFiles, instructions: instructionsFile },
    contract: {
      parameters: structuredClone(input.baseDefinition.parameters),
      overridable: [...input.baseDefinition.overridable],
      pathsFromParam:
        "paths_from" in effectiveDef.value.selection
          ? effectiveDef.value.selection.paths_from
          : null,
    },
    discovery,
  });
}

/** Resolve one pinned catalog procedure from a verified local Git bundle. */
export async function resolveCatalogProcedure(input: {
  repository: string;
  instanceId: string;
  alias: string;
  catalogRepository: string;
  revision: string;
  qualifiedName: string;
  gitDir: string;
  with?: Readonly<Record<string, unknown>> | undefined;
  overrides?: Readonly<Record<string, unknown>> | undefined;
  policy?: HostPolicy | undefined;
  enforceCeilings?: boolean | undefined;
}): Promise<ResolveOutcome<ResolvedProcedure>> {
  const source = authorizedCatalogSource(input);
  if (!source.ok) return source;
  const { catalogRepo, location } = source.value;

  const bundle = await openCatalogBundle({
    gitDir: input.gitDir,
    repository: catalogRepo,
    revision: input.revision,
    location,
  });
  if (!bundle.ok) return bundle;

  try {
    const loaded = await loadCatalogDefinition(
      bundle.value,
      input.qualifiedName,
      {
        allowedReaders: input.policy?.allowedReaders,
        sanitizePolicy: input.policy?.sanitizePolicy,
      },
    );
    if (!loaded.ok) return loaded;

    const {
      definitionPath,
      packageDir,
      definitionFile,
      rawDefinition,
      definition,
    } = loaded.value;
    return await assembleResolved({
      repository: input.repository,
      instanceId: input.instanceId,
      origin: "catalog",
      source: bundle.value.repository,
      alias: input.alias,
      revision: bundle.value.revision,
      treeId: bundle.value.treeId,
      definitionPath,
      definitionDigest: definitionFile.sha256,
      definitionBytes: definitionFile.bytes.byteLength,
      catalogAsset: {
        path: bundle.value.catalogPath,
        sha256: bundle.value.catalogSha256,
        role: "catalog",
        bytes: bundle.value.catalogBytes,
      },
      baseDefinition: definition,
      rawDefinition,
      suppliedWith: input.with ?? {},
      suppliedOverrides: input.overrides ?? {},
      reader: bundle.value.packageReader(packageDir, definitionPath),
      policy: input.policy,
      enforceCeilings: input.enforceCeilings ?? true,
      location: definitionPath,
    });
  } finally {
    bundle.value.close();
  }
}

export function readTrustedStudyFile(
  studyFile: string,
): ResolveOutcome<string> {
  const bytes = readRegularFileNoFollow(
    studyFile,
    undefined,
    studyFile,
    MAX_YAML_BYTES,
  );
  if (!bytes.ok) return bytes;
  try {
    return ok(new TextDecoder("utf-8", { fatal: true }).decode(bytes.value));
  } catch (error) {
    return resolveFailed("invalid-yaml", `${studyFile} is not valid UTF-8`, {
      location: studyFile,
      cause: error,
    });
  }
}

async function resolveStudyEntry(
  entry: EnabledProcedureEntry,
  context: {
    repository: string;
    studyLabel: string;
    catalogs: ReadonlyMap<string, CatalogPin>;
    catalogSources: ReadonlyMap<string, string>;
    inlineReader: PackageReader;
    policy?: HostPolicy | undefined;
    enforceCeilings: boolean;
  },
): Promise<ResolveOutcome<ResolvedProcedure>> {
  if (entry.uses !== undefined) {
    const pin = context.catalogs.get(entry.uses.alias);
    if (pin === undefined) {
      return resolveFailed(
        "missing-pin",
        `instance ${entry.id} references undeclared catalog alias ${JSON.stringify(entry.uses.alias)}`,
        { field: "uses", location: context.studyLabel },
      );
    }
    const gitDir = context.catalogSources.get(pin.repository);
    if (gitDir === undefined) {
      return resolveFailed(
        "missing-file",
        `no local catalog bundle supplied for ${pin.repository} (remote fetches are out of scope)`,
        {
          field: `procedures.catalogs.${pin.alias}`,
          location: context.studyLabel,
        },
      );
    }
    return resolveCatalogProcedure({
      repository: context.repository,
      instanceId: entry.id,
      alias: pin.alias,
      catalogRepository: pin.repository,
      revision: pin.revision,
      qualifiedName: entry.uses.name,
      gitDir,
      with: entry.with,
      overrides: entry.overrides,
      policy: context.policy,
      enforceCeilings: context.enforceCeilings,
    });
  }

  const canonicalInline = canonicalJson(entry.rawDefinition);
  return assembleResolved({
    repository: context.repository,
    instanceId: entry.id,
    origin: "inline",
    source: context.studyLabel,
    alias: null,
    revision: null,
    treeId: null,
    definitionPath: `${context.studyLabel}#${entry.id}`,
    definitionDigest: sha256(canonicalInline),
    definitionBytes: Buffer.byteLength(canonicalInline, "utf8"),
    baseDefinition: entry.definition as ProcedureDefinition,
    rawDefinition: entry.rawDefinition as Record<string, unknown>,
    suppliedWith: entry.with,
    suppliedOverrides: entry.overrides,
    reader: context.inlineReader,
    policy: context.policy,
    enforceCeilings: context.enforceCeilings,
    location: `${context.studyLabel}#${entry.id}`,
  });
}

/** Resolve every enabled procedure (or one named `instanceId`) in a trusted `study.yaml`. */
export async function resolveStudyProcedures(
  input: ResolveStudyInput,
): Promise<ResolveOutcome<readonly ResolvedProcedure[]>> {
  const studyPath = resolve(input.studyFile);
  const studyLabel = "study.yaml";
  const yamlText = readTrustedStudyFile(studyPath);
  if (!yamlText.ok) return yamlText;

  const config = parseStudyProcedures(yamlText.value, studyLabel, {
    allowedReaders: input.policy?.allowedReaders,
    sanitizePolicy: input.policy?.sanitizePolicy,
  });
  if (!config.ok) return config;

  const catalogSources = new Map<string, string>();
  for (const source of input.catalogs ?? []) {
    catalogSources.set(normalizeRepository(source.repository), source.gitDir);
  }
  const inlineDir = openInlineDirectory({
    rootDir: dirname(studyPath),
    sourceLabel: studyLabel,
  });
  if (!inlineDir.ok) return inlineDir;

  const targetEntries =
    input.instanceId === undefined
      ? config.value.enabled
      : config.value.enabled.filter((item) => item.id === input.instanceId);
  if (input.instanceId !== undefined && targetEntries.length === 0) {
    return resolveFailed(
      "missing-file",
      `instance ${JSON.stringify(input.instanceId)} was not found in ${studyLabel}`,
      { field: "instance", location: studyLabel },
    );
  }

  const results: ResolvedProcedure[] = [];
  for (const entry of targetEntries) {
    const resolved = await resolveStudyEntry(entry, {
      repository: input.repository,
      studyLabel,
      catalogs: config.value.catalogs,
      catalogSources,
      inlineReader: inlineDir.value,
      policy: input.policy,
      enforceCeilings: input.enforceCeilings ?? true,
    });
    if (!resolved.ok) return resolved;
    results.push(resolved.value);
  }
  return ok(results);
}

function diffAssets(
  beforeAssets: readonly RecordedAsset[],
  afterAssets: readonly RecordedAsset[],
): AssetDiff[] {
  const keyOf = (a: RecordedAsset) => `${a.role}:${a.path}`;
  const prevMap = new Map(beforeAssets.map((a) => [keyOf(a), a]));
  const nextMap = new Map(afterAssets.map((a) => [keyOf(a), a]));
  const keys = [...new Set([...prevMap.keys(), ...nextMap.keys()])].sort(
    byCodeUnit,
  );
  const diffs: AssetDiff[] = [];
  for (const key of keys) {
    const before = prevMap.get(key);
    const after = nextMap.get(key);
    if (before === undefined && after !== undefined) {
      diffs.push({
        path: after.path,
        role: after.role,
        change: "added",
        beforeSha256: null,
        afterSha256: after.sha256,
      });
    } else if (before !== undefined && after === undefined) {
      diffs.push({
        path: before.path,
        role: before.role,
        change: "removed",
        beforeSha256: before.sha256,
        afterSha256: null,
      });
    } else if (
      before !== undefined &&
      after !== undefined &&
      before.sha256 !== after.sha256
    ) {
      diffs.push({
        path: after.path,
        role: after.role,
        change: "modified",
        beforeSha256: before.sha256,
        afterSha256: after.sha256,
      });
    }
  }
  return diffs;
}

function diffScopeReasons(
  prev: ExecutableSettings,
  next: ExecutableSettings,
  inputsChanged: boolean,
): string[] {
  const reasons: string[] = [];
  if (canonicalJson(prev.selection) !== canonicalJson(next.selection)) {
    reasons.push("selection paths changed");
  }
  if (prev.outcomes.metric !== next.outcomes.metric) {
    reasons.push("outcome metric changed");
  }
  if (canonicalJson(prev.parameters) !== canonicalJson(next.parameters)) {
    reasons.push("bound parameters changed");
  }
  if (inputsChanged) {
    reasons.push("executable check or prompt assets changed");
  }
  return reasons;
}

function summaryEndpoint(resolved: ResolvedProcedure) {
  return {
    origin: resolved.provenance.origin,
    source: resolved.provenance.source,
    revision: resolved.provenance.revision,
    sourceDigest: resolved.provenance.sourceDigest,
    settingsDigest: resolved.requested.settingsDigest,
    executableInputsDigest: resolved.requested.executableInputsDigest,
  };
}

/** Compare an earlier resolved instance against a proposed upgrade for the same instance ID. */
export function compareUpgrade(
  previous: ResolvedProcedure,
  next: ResolvedProcedure,
): ResolveOutcome<UpgradeComparison> {
  if (previous.id !== next.id) {
    return resolveFailed(
      "invalid-type",
      `cannot compare upgrade across different instance ids (${previous.id} vs ${next.id})`,
    );
  }
  if (previous.repository !== next.repository) {
    return resolveFailed(
      "invalid-type",
      `cannot compare upgrade across different repositories (${previous.repository} vs ${next.repository})`,
    );
  }

  const prevSet = previous.requested.executableSettings;
  const nextSet = next.requested.executableSettings;
  const addedAccess = nextSet.access.filter((a) => !prevSet.access.includes(a));
  const addedOutputs = nextSet.outputs.filter(
    (o) => !prevSet.outputs.includes(o),
  );
  const addedContext = nextSet.context.filter(
    (c) => !prevSet.context.includes(c),
  );
  const profileChanged =
    (prevSet.agent?.profile ?? null) !== (nextSet.agent?.profile ?? null);

  const provenanceChanged =
    previous.provenance.sourceDigest !== next.provenance.sourceDigest;
  const executableSettingsChanged =
    previous.requested.settingsDigest !== next.requested.settingsDigest;
  const executableInputsChanged =
    previous.requested.executableInputsDigest !==
    next.requested.executableInputsDigest;
  const scopeReasons = diffScopeReasons(
    prevSet,
    nextSet,
    executableInputsChanged,
  );

  const sameSource =
    previous.provenance.origin === next.provenance.origin &&
    previous.provenance.source === next.provenance.source &&
    previous.provenance.qualifiedName === next.provenance.qualifiedName;
  const changedAssets = diffAssets(
    previous.provenance.assets,
    next.provenance.assets,
  );
  const contractUnchanged =
    canonicalJson(previous.contract) === canonicalJson(next.contract);
  const discoveryChanged =
    canonicalJson(previous.discovery) !== canonicalJson(next.discovery);
  const assetsDiscoveryScoped = changedAssets.every(
    (asset) =>
      asset.role === "definition" ||
      asset.role === "discovery-docs" ||
      asset.role === "discovery-example",
  );

  return ok({
    instanceId: previous.id,
    repository: previous.repository,
    from: summaryEndpoint(previous),
    to: summaryEndpoint(next),
    provenanceChanged,
    executableSettingsChanged,
    executableInputsChanged,
    discoveryOnlyChange:
      sameSource &&
      provenanceChanged &&
      !executableSettingsChanged &&
      !executableInputsChanged &&
      contractUnchanged &&
      discoveryChanged &&
      assetsDiscoveryScoped,
    changedAssets,
    capabilityChanges: {
      addedAccess,
      removedAccess: prevSet.access.filter((a) => !nextSet.access.includes(a)),
      addedOutputs,
      removedOutputs: prevSet.outputs.filter(
        (o) => !nextSet.outputs.includes(o),
      ),
      addedContext,
      removedContext: prevSet.context.filter(
        (c) => !nextSet.context.includes(c),
      ),
      profileChanged,
      budgetChanged:
        canonicalJson(prevSet.budget) !== canonicalJson(nextSet.budget),
    },
    scopeOrMeaningChanged: scopeReasons.length > 0,
    scopeReasons,
    requiresReapproval:
      addedAccess.length > 0 ||
      addedOutputs.length > 0 ||
      addedContext.length > 0 ||
      profileChanged,
  });
}
