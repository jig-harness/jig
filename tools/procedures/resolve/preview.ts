/**
 * Offline Jig Exchange preview builder and Markdown renderer
 * ([Jig Exchange](../../../design/exchange.md),
 * [ADR-0032](../../../docs/adr/ADR-0032-procedure-permissions.md)).
 */
import { byCodeUnit } from "../../../plugin/dispatch/lib/progress-review-digest.ts";
import { ok } from "../../../plugin/shared/outcome.ts";
import { digestOf } from "../canonical.ts";
import { normalizeRepository } from "../store/identity.ts";
import {
  type CatalogBundleHandle,
  collectProgramAssets,
  loadCatalogDefinition,
  openCatalogBundle,
} from "./bundle.ts";
import { checkSourceAuthorization } from "./capabilities.ts";
import { verifyDiscoveryAssets } from "./discovery.ts";
import { resolveCatalogProcedure, resolveStudyProcedures } from "./resolve.ts";
import type {
  EvaluationEvidenceRecord,
  ExchangePreview,
  ExecutableSettings,
  HostPolicy,
  LocalCatalogSource,
  ProcedureDefinition,
  RejectedEvidence,
  ResolvedProcedure,
  ResolveOutcome,
  ValidatedDiscovery,
} from "./types.ts";
import { resolveFailed } from "./types.ts";

const DESCRIPTIVE_LABEL =
  "Author-supplied descriptive metadata (untrusted; not authoritative for capabilities or execution)";

export interface PreviewCatalogInput {
  catalogRepository: string;
  revision: string;
  qualifiedName: string;
  gitDir: string;
  localContext?:
    | {
        repository: string;
        instanceId: string;
        alias?: string | undefined;
        with?: Readonly<Record<string, unknown>> | undefined;
        overrides?: Readonly<Record<string, unknown>> | undefined;
      }
    | undefined;
  policy?: HostPolicy | undefined;
  evidence?: readonly EvaluationEvidenceRecord[] | undefined;
  expectedProfileDigest?: string | null | undefined;
}

type EvidenceMismatch = RejectedEvidence["mismatches"][number];

function recordMismatches(
  record: EvaluationEvidenceRecord,
  expected: {
    revision: string;
    settingsDigest: string;
    inputsDigest: string;
    profileDigest: string | null;
  },
): EvidenceMismatch[] {
  const mismatches: EvidenceMismatch[] = [];
  if (record.revision !== expected.revision) mismatches.push("revision");
  if (record.settingsDigest !== expected.settingsDigest) {
    mismatches.push("settingsDigest");
  }
  if (record.executableInputsDigest !== expected.inputsDigest) {
    mismatches.push("executableInputsDigest");
  }
  if (
    expected.profileDigest === null ||
    record.profileDigest !== expected.profileDigest
  ) {
    mismatches.push("profileDigest");
  }
  return mismatches;
}

function matchEvaluationEvidence(input: {
  revision: string;
  settingsDigest: string;
  inputsDigest: string;
  profileDigest: string | null;
  candidates: readonly EvaluationEvidenceRecord[];
}): ExchangePreview["evidence"] {
  const authorEvaluated: EvaluationEvidenceRecord[] = [];
  const independentlyReproduced: EvaluationEvidenceRecord[] = [];
  const rejected: RejectedEvidence[] = [];

  for (const record of input.candidates) {
    const mismatches = recordMismatches(record, input);
    if (mismatches.length > 0) {
      rejected.push({
        evaluatedAt: record.evaluatedAt,
        provenance: record.provenance,
        mismatches,
      });
      continue;
    }
    if (record.provenance === "author-evaluated") {
      authorEvaluated.push(record);
    } else {
      independentlyReproduced.push(record);
    }
  }

  const verifiedCount = authorEvaluated.length + independentlyReproduced.length;
  if (verifiedCount === 0) {
    return {
      status: "unverified",
      authorEvaluated: [],
      independentlyReproduced: [],
      rejected,
      measuredCost: "unknown",
      note:
        rejected.length === 0
          ? "No evaluation evidence was supplied for this revision, configuration and profile."
          : "All supplied evaluation records failed revision, configuration or profile verification.",
    };
  }

  const costs = [...authorEvaluated, ...independentlyReproduced]
    .map((entry) => entry.measuredCost)
    .filter((cost): cost is { amount: number; unit: string } => cost !== null);

  return {
    status: "verified",
    authorEvaluated,
    independentlyReproduced,
    rejected,
    measuredCost: costs.length === 0 ? "unknown" : costs,
    note: `${verifiedCount} matching evaluation record(s) verified for this revision, configuration and profile.`,
  };
}

function descriptiveSection(
  discovery: ValidatedDiscovery | null,
): ExchangePreview["descriptive"] {
  if (discovery === null) {
    return {
      present: false,
      authoritative: false,
      label: DESCRIPTIVE_LABEL,
      version: null,
      title: null,
      summary: null,
      topics: [],
      docs: null,
      example: null,
    };
  }
  return {
    present: true,
    authoritative: false,
    label: DESCRIPTIVE_LABEL,
    version: discovery.version,
    title: discovery.title,
    summary: discovery.summary,
    topics: [...discovery.topics],
    docs: { path: discovery.docs, sha256: discovery.docsDigest },
    example:
      discovery.example !== undefined && discovery.exampleDigest !== null
        ? { path: discovery.example, sha256: discovery.exampleDigest }
        : null,
  };
}

function previewFromResolved(
  resolved: ResolvedProcedure,
  evidenceCandidates: readonly EvaluationEvidenceRecord[],
  expectedProfileDigest: string | null,
): ExchangePreview {
  const settings = resolved.requested.executableSettings;
  const effectiveProfileDigest =
    expectedProfileDigest ?? resolved.capabilities.granted.hostBinding;
  const expectedRevision =
    resolved.provenance.revision ?? resolved.provenance.definitionDigest;

  return {
    kind: "procedure",
    source: {
      origin: resolved.provenance.origin,
      repository:
        resolved.provenance.origin === "catalog"
          ? resolved.provenance.source
          : null,
      qualifiedName: resolved.provenance.qualifiedName,
      revision: resolved.provenance.revision,
      definitionDigest: resolved.provenance.definitionDigest,
      sourceDigest: resolved.provenance.sourceDigest,
      settingsDigest: resolved.requested.settingsDigest,
      executableInputsDigest: resolved.requested.executableInputsDigest,
    },
    descriptive: descriptiveSection(resolved.discovery),
    requirements: {
      procedureApi: settings.requires.procedure_api,
      triggers: [...settings.triggers],
      selectionSource: settings.selection.source,
      parameters: resolved.contract.parameters,
      overridable: resolved.contract.overridable,
      context: [...settings.context],
      checkRuntime: settings.check.runtime,
      checkProgram: resolved.executableAssets.program[0].path,
      agentProfile: settings.agent?.profile ?? null,
      access: [...settings.access],
      outputs: [...settings.outputs],
      budget: { ...settings.budget },
      outcomeMetric: settings.outcomes.metric,
    },
    localDecision: {
      evaluated: true,
      authorized: resolved.capabilities.authorized,
      grantedAccess: [...resolved.capabilities.granted.access],
      grantedOutputs: [...resolved.capabilities.granted.outputs],
      missing: [...resolved.capabilities.missing],
      denialReason: resolved.capabilities.denialReason,
      profileDigest: resolved.capabilities.granted.hostBinding,
    },
    evidence: matchEvaluationEvidence({
      revision: expectedRevision,
      settingsDigest: resolved.requested.settingsDigest,
      inputsDigest: resolved.requested.executableInputsDigest,
      profileDigest: effectiveProfileDigest,
      candidates: evidenceCandidates,
    }),
    directory: {
      available: false,
      note: "Private offline preview; no public directory or remote index was queried.",
    },
  };
}

function standaloneBaseSettings(def: ProcedureDefinition): ExecutableSettings {
  return {
    version: def.version,
    name: def.name,
    requires: { procedure_api: def.requires.procedure_api },
    triggers: [...def.triggers].sort(byCodeUnit),
    selection: {
      source: def.selection.source,
      paths: "paths" in def.selection ? [...def.selection.paths] : [],
    },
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
    parameters: {},
  };
}

async function collectStandaloneDigests(
  bundle: CatalogBundleHandle,
  definition: ProcedureDefinition,
  definitionPath: string,
  definitionSha256: string,
  packageDir: string,
): Promise<
  ResolveOutcome<{
    program: readonly { path: string; sha256: string }[];
    prompt: { path: string; sha256: string } | null;
    discovery: ValidatedDiscovery | null;
    assets: readonly { path: string; sha256: string }[];
  }>
> {
  const reader = bundle.packageReader(packageDir);
  const programAssets = await collectProgramAssets(
    reader,
    definition.check.program,
    definitionPath,
  );
  if (!programAssets.ok) return programAssets;

  const promptFile =
    definition.agent === null
      ? ok(null)
      : await reader.readFile(
          definition.agent.instructions,
          "agent.instructions",
        );
  if (!promptFile.ok) return promptFile;
  const prompt =
    promptFile.value === null
      ? null
      : { path: promptFile.value.path, sha256: promptFile.value.sha256 };

  const validatedDisc =
    definition.discovery === null
      ? ok(null)
      : await verifyDiscoveryAssets(
          definition.discovery,
          reader,
          definitionPath,
        );
  if (!validatedDisc.ok) return validatedDisc;
  const discovery = validatedDisc.value?.discovery ?? null;

  const program = [
    {
      path: programAssets.value.entry.path,
      sha256: programAssets.value.entry.sha256,
    },
    ...programAssets.value.imports.map((f) => ({
      path: f.path,
      sha256: f.sha256,
    })),
  ];
  const discoveryAssets =
    discovery === null
      ? []
      : [
          { path: discovery.docs, sha256: discovery.docsDigest },
          ...(discovery.example !== undefined &&
          discovery.exampleDigest !== null
            ? [{ path: discovery.example, sha256: discovery.exampleDigest }]
            : []),
        ];
  const assets = [
    { path: bundle.catalogPath, sha256: bundle.catalogSha256 },
    { path: definitionPath, sha256: definitionSha256 },
    ...program,
    ...(prompt === null ? [] : [prompt]),
    ...discoveryAssets,
  ].sort((a, b) => byCodeUnit(a.path, b.path));

  return ok({ program, prompt, discovery, assets });
}

async function previewStandaloneBundle(
  bundle: CatalogBundleHandle,
  input: PreviewCatalogInput,
): Promise<ResolveOutcome<ExchangePreview>> {
  const loaded = await loadCatalogDefinition(bundle, input.qualifiedName, {
    allowedReaders: input.policy?.allowedReaders,
    sanitizePolicy: input.policy?.sanitizePolicy,
  });
  if (!loaded.ok) return loaded;

  const { definitionPath, packageDir, definitionFile, definition } =
    loaded.value;
  const digests = await collectStandaloneDigests(
    bundle,
    definition,
    definitionPath,
    definitionFile.sha256,
    packageDir,
  );
  if (!digests.ok) return digests;

  const baseSettings = standaloneBaseSettings(definition);
  const settingsDigest = digestOf(baseSettings);
  const executableInputsDigest = digestOf({
    version: 1,
    settingsDigest,
    program: digests.value.program,
    instructions: digests.value.prompt,
  });
  const sourceDigest = digestOf({
    origin: "catalog",
    source: bundle.repository,
    qualifiedName: definition.name,
    revision: bundle.revision,
    treeId: bundle.treeId,
    definitionPath,
    definitionDigest: definitionFile.sha256,
    assets: digests.value.assets,
  });

  return ok({
    kind: "procedure",
    source: {
      origin: "catalog",
      repository: bundle.repository,
      qualifiedName: definition.name,
      revision: bundle.revision,
      definitionDigest: definitionFile.sha256,
      sourceDigest,
      settingsDigest,
      executableInputsDigest,
    },
    descriptive: descriptiveSection(digests.value.discovery),
    requirements: {
      procedureApi: definition.requires.procedure_api,
      triggers: baseSettings.triggers,
      selectionSource: baseSettings.selection.source,
      parameters: definition.parameters,
      overridable: definition.overridable,
      context: baseSettings.context,
      checkRuntime: baseSettings.check.runtime,
      checkProgram: definition.check.program,
      agentProfile: baseSettings.agent?.profile ?? null,
      access: baseSettings.access,
      outputs: baseSettings.outputs,
      budget: baseSettings.budget,
      outcomeMetric: baseSettings.outcomes.metric,
    },
    localDecision: {
      evaluated: false,
      authorized: false,
      grantedAccess: [],
      grantedOutputs: [],
      missing: baseSettings.access.map((acc) => `access:${acc}`),
      denialReason: "preview only; host grants have not been applied",
      profileDigest: input.expectedProfileDigest ?? null,
    },
    evidence: matchEvaluationEvidence({
      revision: bundle.revision,
      settingsDigest,
      inputsDigest: executableInputsDigest,
      profileDigest: input.expectedProfileDigest ?? null,
      candidates: input.evidence ?? [],
    }),
    directory: {
      available: false,
      note: "Private offline preview; no public directory or remote index was queried.",
    },
  });
}

/** Preview a verified pinned catalog package offline without executing code or contacting the network. */
export async function previewCatalogProcedure(
  input: PreviewCatalogInput,
): Promise<ResolveOutcome<ExchangePreview>> {
  const catalogRepo = normalizeRepository(input.catalogRepository);
  const location = `${catalogRepo}@${input.revision || "<unpinned>"}:${input.qualifiedName}`;

  const auth = checkSourceAuthorization(
    catalogRepo,
    input.revision,
    input.policy,
    location,
  );
  if (!auth.ok) return auth;

  if (input.localContext !== undefined) {
    const resolved = await resolveCatalogProcedure({
      repository: input.localContext.repository,
      instanceId: input.localContext.instanceId,
      alias: input.localContext.alias ?? "local",
      catalogRepository: catalogRepo,
      revision: input.revision,
      qualifiedName: input.qualifiedName,
      gitDir: input.gitDir,
      with: input.localContext.with,
      overrides: input.localContext.overrides,
      policy: input.policy,
      enforceCeilings: false,
    });
    return resolved.ok
      ? ok(
          previewFromResolved(
            resolved.value,
            input.evidence ?? [],
            input.expectedProfileDigest ?? null,
          ),
        )
      : resolved;
  }

  const bundle = await openCatalogBundle({
    gitDir: input.gitDir,
    repository: catalogRepo,
    revision: input.revision,
    location,
  });
  if (!bundle.ok) return bundle;
  try {
    return await previewStandaloneBundle(bundle.value, input);
  } finally {
    bundle.value.close();
  }
}

/** Preview one resolved instance from a trusted `study.yaml` offline. */
export async function previewStudyInstance(input: {
  repository: string;
  studyFile: string;
  instanceId: string;
  catalogs?: readonly LocalCatalogSource[] | undefined;
  policy?: HostPolicy | undefined;
  evidence?: readonly EvaluationEvidenceRecord[] | undefined;
  expectedProfileDigest?: string | null | undefined;
}): Promise<ResolveOutcome<ExchangePreview>> {
  const resolved = await resolveStudyProcedures({
    repository: input.repository,
    studyFile: input.studyFile,
    catalogs: input.catalogs,
    policy: input.policy,
    enforceCeilings: false,
    instanceId: input.instanceId,
  });
  if (!resolved.ok) return resolved;
  const target = resolved.value[0];
  if (target === undefined) {
    return resolveFailed(
      "missing-file",
      `instance ${JSON.stringify(input.instanceId)} was not found in study`,
      { field: "instance", location: "study.yaml" },
    );
  }
  return ok(
    previewFromResolved(
      target,
      input.evidence ?? [],
      input.expectedProfileDigest ?? null,
    ),
  );
}

/** Render an `ExchangePreview` as safe plain Markdown. */
export function renderPreviewMarkdown(preview: ExchangePreview): string {
  const heading = preview.descriptive.title ?? preview.source.qualifiedName;
  const costText =
    preview.evidence.measuredCost === "unknown"
      ? "unknown"
      : preview.evidence.measuredCost
          .map((c) => `${c.amount} ${c.unit}`)
          .join(", ");
  const lines: string[] = [
    `# ${heading}`,
    "",
    `- **Kind:** ${preview.kind}`,
    `- **Qualified name:** \`${preview.source.qualifiedName}\``,
    `- **Origin:** ${preview.source.origin}`,
    ...(preview.source.repository !== null
      ? [`- **Repository:** \`${preview.source.repository}\``]
      : []),
    ...(preview.source.revision !== null
      ? [`- **Revision:** \`${preview.source.revision}\``]
      : []),
    `- **Settings digest:** \`${preview.source.settingsDigest}\``,
    `- **Executable inputs digest:** \`${preview.source.executableInputsDigest}\``,
    `- **Source digest:** \`${preview.source.sourceDigest}\``,
    "",
    "## Descriptive metadata (author-supplied, not authoritative)",
    "",
  ];

  if (!preview.descriptive.present) {
    lines.push("_No discovery block declared._");
  } else {
    lines.push(
      `> ${preview.descriptive.label}`,
      "",
      preview.descriptive.summary ?? "",
      "",
    );
    lines.push(`- **Topics:** ${preview.descriptive.topics.join(", ")}`);
    if (preview.descriptive.docs !== null) {
      lines.push(
        `- **Docs:** \`${preview.descriptive.docs.path}\` (\`${preview.descriptive.docs.sha256.slice(0, 12)}\`)`,
      );
    }
    if (preview.descriptive.example !== null) {
      lines.push(
        `- **Example:** \`${preview.descriptive.example.path}\` (\`${preview.descriptive.example.sha256.slice(0, 12)}\`)`,
      );
    }
  }

  lines.push(
    "",
    "## Verified requirements (authoritative from procedure definition)",
    "",
    `- **Procedure API:** ${preview.requirements.procedureApi}`,
    `- **Requested access:** ${preview.requirements.access.join(", ")}`,
    `- **Outputs:** ${preview.requirements.outputs.join(", ")}`,
    `- **Context readers:** ${preview.requirements.context.join(", ")}`,
    `- **Check:** \`${preview.requirements.checkProgram}\` (${preview.requirements.checkRuntime})`,
    `- **Agent profile:** ${preview.requirements.agentProfile ?? "none"}`,
    `- **Timeout:** ${preview.requirements.budget.timeoutMs} ms`,
    `- **Outcome metric:** \`${preview.requirements.outcomeMetric}\``,
    "",
    "## Local grant decision",
    "",
    `- **Authorized:** ${preview.localDecision.authorized ? "yes" : "no"}`,
    `- **Granted access:** ${preview.localDecision.grantedAccess.length > 0 ? preview.localDecision.grantedAccess.join(", ") : "none"}`,
    ...(preview.localDecision.denialReason !== null
      ? [`- **Note:** ${preview.localDecision.denialReason}`]
      : []),
    "",
    "## Evaluation evidence",
    "",
    `- **Status:** ${preview.evidence.status}`,
    `- **Measured cost:** ${costText}`,
    `- **Author evaluated:** ${preview.evidence.authorEvaluated.length}`,
    `- **Independently reproduced:** ${preview.evidence.independentlyReproduced.length}`,
    `- **Rejected (mismatched):** ${preview.evidence.rejected.length}`,
    `- **Detail:** ${preview.evidence.note}`,
    "",
  );
  return lines.join("\n");
}
