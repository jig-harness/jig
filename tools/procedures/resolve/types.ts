/**
 * Contracts for resolving pinned and inline Jig Procedures and rendering
 * offline Jig Exchange previews
 * ([ADR-0032](../../../docs/adr/ADR-0032-procedure-permissions.md),
 * [pilot protocol](../../../docs/procedure-pilot.md),
 * [Jig Exchange](../../../design/exchange.md)).
 *
 * Every boundary separates three distinct concerns:
 * 1. Requested settings (`requested`) — canonical executable settings and
 *    consumer-supplied parameter values/overrides.
 * 2. Effective capabilities (`capabilities`) — the intersection of what the
 *    procedure asks, repository policy, current host grants and runner
 *    capabilities. Publishers grant nothing.
 * 3. Provenance (`provenance`) — where the bytes came from, exact pin, and
 *    SHA-256 digests of every consumed asset, kept separate from executable
 *    settings so equivalent inline and pinned definitions match while
 *    non-executable edits (such as discovery topics) change provenance alone.
 */
import type { Failure } from "../../../plugin/shared/outcome.ts";
import type { StagedFile } from "../contract.ts";
import type { Access, GrantSources, Limits } from "../grants.ts";
import type { SanitizePolicy } from "../sanitize.ts";

/** Supported procedure definition schema version. */
export const PROCEDURE_VERSION = 1 as const;
/** Supported procedure runtime interface version (`requires.procedure_api`). */
export const SUPPORTED_PROCEDURE_API = 1 as const;
/** Supported Exchange discovery metadata version. */
export const DISCOVERY_VERSION = 1 as const;
/** Supported catalog manifest version. */
export const CATALOG_VERSION = 1 as const;

/** Closed set of pilot evidence readers (connectors). */
export const PILOT_CONTEXT_READERS = [
  "changed_paths",
  "test_ownership",
  "validation_plan",
  "workflow_scope",
  "configuration_reference",
  "setting_behavior",
] as const;

export type PilotContextReader = (typeof PILOT_CONTEXT_READERS)[number];

/** Closed set of pilot triggers. */
export const PILOT_TRIGGERS = ["manual"] as const;
export type PilotTrigger = (typeof PILOT_TRIGGERS)[number];

/** Closed set of pilot check runtimes. */
export const PILOT_RUNTIMES = ["bun"] as const;
export type PilotRuntime = (typeof PILOT_RUNTIMES)[number];

/** Closed set of pilot output destinations. */
export const PILOT_OUTPUTS = ["local"] as const;
export type PilotOutput = (typeof PILOT_OUTPUTS)[number];

/**
 * Closed set of leaf paths a publisher is allowed to declare in `overridable`.
 * Identity, executable code, host permissions, outputs and source pins can
 * never be marked overridable.
 */
export const ALLOWLISTED_OVERRIDABLE_LEAVES = [
  "budget.timeout",
  "budget.check_timeout",
  "budget.judge_timeout",
  "budget.input_tokens",
  "budget.output_tokens",
  "budget.procedure_micros",
  "selection.paths",
  "triggers",
] as const;

export type OverridableLeaf = (typeof ALLOWLISTED_OVERRIDABLE_LEAVES)[number];

/** Closed set of failure codes returned by resolution and offline preview. */
export type ResolveCode =
  | "invalid-yaml"
  | "duplicate-key"
  | "unknown-key"
  | "invalid-type"
  | "undeclared-override"
  | "path-escape"
  | "symlink-refused"
  | "missing-pin"
  | "missing-file"
  | "tampered"
  | "unauthorized"
  | "nested-source"
  | "unsafe-text"
  | "private-field"
  | "executable-metadata"
  | "unreadable";

/** Structured failure carrying the exact field and source location when known. */
export interface ResolveFailure extends Failure<ResolveCode> {
  field?: string;
  location?: string;
}

export type ResolveOutcome<T> =
  | { ok: true; value: T }
  | { ok: false; failure: ResolveFailure };

export function resolveFailed(
  code: ResolveCode,
  reason: string,
  details?: {
    field?: string | undefined;
    location?: string | undefined;
    cause?: unknown;
  },
): { ok: false; failure: ResolveFailure } {
  const failure: ResolveFailure = { code, reason };
  if (details?.field !== undefined) failure.field = details.field;
  if (details?.location !== undefined) failure.location = details.location;
  if (details?.cause !== undefined) failure.cause = details.cause;
  return { ok: false, failure };
}

/** Typed parameter declarations accepted by a procedure definition. */
export type ParameterSpec =
  | {
      type: "paths";
      required?: boolean;
      default?: readonly string[];
      min_items?: number;
      max_items?: number;
    }
  | {
      type: "string";
      required?: boolean;
      default?: string;
      min_length?: number;
      max_length?: number;
      enum?: readonly string[];
    }
  | {
      type: "integer";
      required?: boolean;
      default?: number;
      min?: number;
      max?: number;
    }
  | {
      type: "number";
      required?: boolean;
      default?: number;
      min?: number;
      max?: number;
    }
  | {
      type: "boolean";
      required?: boolean;
      default?: boolean;
    }
  | {
      type: "duration";
      required?: boolean;
      default?: string;
      min?: string;
      max?: string;
    };

/** Optional Exchange discovery metadata, strictly descriptive and non-executable. */
export interface DiscoveryBlock {
  version: 1;
  title: string;
  summary: string;
  topics: readonly string[];
  docs: string;
  example?: string;
}

/** Validated discovery metadata paired with verified asset digests. */
export interface ValidatedDiscovery extends DiscoveryBlock {
  docsDigest: string;
  exampleDigest: string | null;
}

/** Parsed and validated procedure definition before consumer binding. */
export interface ProcedureDefinition {
  version: 1;
  name: string;
  requires: { procedure_api: 1 };
  parameters: Readonly<Record<string, ParameterSpec>>;
  overridable: readonly OverridableLeaf[];
  triggers: readonly PilotTrigger[];
  selection:
    | { source: "changes"; paths: readonly string[] }
    | { source: "changes"; paths_from: string };
  context: readonly string[];
  check: { program: string; runtime: PilotRuntime };
  agent: { profile: string; instructions: string } | null;
  access: readonly Access[];
  budget: {
    timeout: string;
    timeoutMs: number;
    checkTimeoutMs?: number;
    judgeTimeoutMs?: number;
    inputTokens?: number;
    outputTokens?: number;
    procedureMicros?: number;
  };
  outputs: readonly PilotOutput[];
  outcomes: { metric: string };
  discovery: DiscoveryBlock | null;
}

/** Consumer catalog pin in `study.yaml`. */
export interface CatalogPin {
  /** Local alias declared by the consumer (meaningful only within the consumer). */
  alias: string;
  /** Canonical repository identity (e.g. `example/maintenance`). */
  repository: string;
  /** Full immutable lowercase commit identifier (40 or 64 hex characters). */
  revision: string;
}

/** Consumer instance entry in `study.yaml`. */
export interface EnabledProcedureEntry {
  id: string;
  uses?: { alias: string; name: string; raw: string };
  definition?: ProcedureDefinition;
  /** Raw parsed inline definition object (for canonical digesting). */
  rawDefinition?: unknown;
  with: Readonly<Record<string, unknown>>;
  overrides: Readonly<Record<string, unknown>>;
}

/** Parsed `procedures` section of a trusted `study.yaml`. */
export interface StudyProceduresConfig {
  catalogs: ReadonlyMap<string, CatalogPin>;
  enabled: readonly EnabledProcedureEntry[];
}

/** Host-provided local catalog bundle mapping. Never fetches remote assets. */
export interface LocalCatalogSource {
  /** Canonical repository identity (normalized via `normalizeRepository`). */
  repository: string;
  /** Local path to the repository or its `.git` directory. */
  gitDir: string;
}

/**
 * Host authorization decision checked fresh before reading or showing any
 * catalog package, including a cached one (ADR-0032 § 2).
 */
export interface SourceAuthorization {
  /**
   * Returns `ok` when the host currently authorizes reading `repository` at
   * `revision`, or a denial reason otherwise. Checked on every call.
   */
  authorizeSource(
    repository: string,
    revision: string,
  ): { allowed: true } | { allowed: false; reason: string };
}

/** Host capability policy intersected with what a procedure requests. */
export interface HostPolicy {
  /** Allowed context readers (defaults to `PILOT_CONTEXT_READERS`). */
  allowedReaders?: readonly string[];
  /** Approved output destinations (defaults to `PILOT_OUTPUTS`). */
  allowedOutputs?: readonly PilotOutput[];
  /** Host grants & machine file sources (from `tools/procedures/grants.ts`). */
  grants?: GrantSources;
  /** Whether the runner demonstrated verified confinement. */
  runnerConfined?: boolean;
  /** Optional host ceiling overrides (may only tighten `CEILINGS`). */
  ceilings?: Partial<Limits>;
  /** Optional authorization gate checked before reading or showing a catalog package. */
  sourceAuthorization?: SourceAuthorization;
  /** Optional sanitize policy checked on discovery text. */
  sanitizePolicy?: SanitizePolicy;
}

/** Canonical executable settings (excludes provenance, aliases and discovery). */
export interface ExecutableSettings {
  version: 1;
  name: string;
  requires: { procedure_api: 1 };
  triggers: readonly PilotTrigger[];
  selection: { source: "changes"; paths: readonly string[] };
  context: readonly string[];
  check: { runtime: PilotRuntime };
  agent: { profile: string } | null;
  access: readonly Access[];
  budget: {
    timeoutMs: number;
    checkTimeoutMs: number;
    judgeTimeoutMs: number;
    inputTokens: number | null;
    outputTokens: number | null;
    procedureMicros: number | null;
  };
  outputs: readonly PilotOutput[];
  outcomes: { metric: string };
  parameters: Readonly<Record<string, unknown>>;
}

/** Recorded digest of one consumed asset, keyed by its package-relative path. */
export interface RecordedAsset {
  path: string;
  sha256: string;
  role:
    | "catalog"
    | "definition"
    | "check-program"
    | "check-import"
    | "prompt"
    | "discovery-docs"
    | "discovery-example";
  bytes: number;
}

/** Provenance of a resolved procedure, strictly separate from executable settings. */
export interface ProcedureProvenance {
  origin: "inline" | "catalog";
  /** For catalog: canonical repo; for inline: trusted study source label. */
  source: string;
  /** Consumer-local catalog alias (`null` for inline). */
  alias: string | null;
  /** Qualified procedure name (`ci/efficiency`, `docs/defaults`). */
  qualifiedName: string;
  /** Exact immutable commit SHA for catalog, or `null` for inline. */
  revision: string | null;
  /** Verified root tree OID for catalog, or `null` for inline. */
  treeId: string | null;
  /** Package-relative path of the definition (`ci/efficiency/procedure.yaml` or study path). */
  definitionPath: string;
  /** SHA-256 of the definition bytes (including discovery for catalog, inline definition for inline). */
  definitionDigest: string;
  /** Every consumed asset recorded by relative path and SHA-256 digest. */
  assets: readonly RecordedAsset[];
  /** SHA-256 over the complete provenance record (changes on origin, pin or topic edits). */
  sourceDigest: string;
}

/** Distinct representation of requested vs granted capabilities. */
export interface EffectiveCapabilities {
  requested: {
    access: readonly Access[];
    outputs: readonly PilotOutput[];
    context: readonly string[];
    agentProfile: string | null;
    limits: Partial<Limits>;
  };
  granted: {
    access: readonly Access[];
    outputs: readonly PilotOutput[];
    context: readonly string[];
    agentProfile: string | null;
    limits: Limits | null;
    hostBinding: string | null;
  };
  /** Required capabilities not granted by policy, host grants or runner. */
  missing: readonly string[];
  /** True only when every required capability is granted and ceilings hold. */
  authorized: boolean;
  denialReason: string | null;
}

/** Fully resolved procedure instance with strict separation of settings, capabilities and provenance. */
export interface ResolvedProcedure {
  id: string;
  repository: string;
  requested: {
    supplied: {
      with: Readonly<Record<string, unknown>>;
      overrides: Readonly<Record<string, unknown>>;
    };
    executableSettings: ExecutableSettings;
    settingsDigest: string;
    executableInputsDigest: string;
  };
  capabilities: EffectiveCapabilities;
  provenance: ProcedureProvenance;
  executableAssets: {
    program: readonly [StagedFile, ...StagedFile[]];
    instructions: StagedFile | null;
  };
  /** Declared parameter schemas and overridable leaves from the verified definition. */
  contract: {
    parameters: Readonly<Record<string, ParameterSpec>>;
    overridable: readonly OverridableLeaf[];
    pathsFromParam: string | null;
  };
  discovery: ValidatedDiscovery | null;
}

/** Asset change recorded between two resolved revisions of the same instance. */
export interface AssetDiff {
  path: string;
  role: RecordedAsset["role"];
  change: "added" | "removed" | "modified";
  beforeSha256: string | null;
  afterSha256: string | null;
}

/** Traceable upgrade diff between an earlier and a proposed resolved instance. */
export interface UpgradeComparison {
  instanceId: string;
  repository: string;
  from: {
    origin: ProcedureProvenance["origin"];
    source: string;
    revision: string | null;
    sourceDigest: string;
    settingsDigest: string;
    executableInputsDigest: string;
  };
  to: {
    origin: ProcedureProvenance["origin"];
    source: string;
    revision: string | null;
    sourceDigest: string;
    settingsDigest: string;
    executableInputsDigest: string;
  };
  provenanceChanged: boolean;
  executableSettingsChanged: boolean;
  executableInputsChanged: boolean;
  discoveryOnlyChange: boolean;
  changedAssets: readonly AssetDiff[];
  capabilityChanges: {
    addedAccess: readonly Access[];
    removedAccess: readonly Access[];
    addedOutputs: readonly PilotOutput[];
    removedOutputs: readonly PilotOutput[];
    addedContext: readonly string[];
    removedContext: readonly string[];
    profileChanged: boolean;
    budgetChanged: boolean;
  };
  scopeOrMeaningChanged: boolean;
  scopeReasons: readonly string[];
  requiresReapproval: boolean;
}

/** Dated evaluation evidence candidate supplied to offline Exchange preview. */
export interface EvaluationEvidenceRecord {
  version: 1;
  /** Exact commit SHA (pinned) or definition digest (inline) that was evaluated. */
  revision: string;
  /** Exact `settingsDigest` that was evaluated. */
  settingsDigest: string;
  /** Exact `executableInputsDigest` that was evaluated. */
  executableInputsDigest: string;
  /** Exact host profile digest (`Authority.binding` or profile hash) evaluated. */
  profileDigest: string;
  evaluatedAt: string;
  provenance: "author-evaluated" | "independently-reproduced";
  method: string;
  model: string | null;
  caseCount: number;
  exclusions: number;
  falseAlarms: number;
  inconclusive: number;
  measuredCost: { amount: number; unit: string } | null;
}

export interface RejectedEvidence {
  evaluatedAt: string;
  provenance: EvaluationEvidenceRecord["provenance"];
  mismatches: readonly (
    | "revision"
    | "settingsDigest"
    | "executableInputsDigest"
    | "profileDigest"
  )[];
}

/** Structured offline Jig Exchange preview, with zero execution or network side effects. */
export interface ExchangePreview {
  kind: "procedure";
  /** Authoritative source identity (never leaks consumer local aliases or filesystem paths). */
  source: {
    origin: "catalog" | "inline";
    repository: string | null;
    qualifiedName: string;
    revision: string | null;
    definitionDigest: string;
    sourceDigest: string;
    settingsDigest: string;
    executableInputsDigest: string;
  };
  /** Author-supplied descriptive metadata, explicitly marked untrusted/non-authoritative. */
  descriptive: {
    present: boolean;
    authoritative: false;
    label: string;
    version: 1 | null;
    title: string | null;
    summary: string | null;
    topics: readonly string[];
    docs: { path: string; sha256: string } | null;
    example: { path: string; sha256: string } | null;
  };
  /** Authoritative compatibility & requested capabilities derived ONLY from the verified definition. */
  requirements: {
    procedureApi: 1;
    triggers: readonly PilotTrigger[];
    selectionSource: "changes";
    parameters: Readonly<Record<string, ParameterSpec>>;
    overridable: readonly OverridableLeaf[];
    context: readonly string[];
    checkRuntime: PilotRuntime;
    checkProgram: string;
    agentProfile: string | null;
    access: readonly Access[];
    outputs: readonly PilotOutput[];
    budget: ExecutableSettings["budget"];
    outcomeMetric: string;
  };
  /** Local grant/policy decision, displayed strictly separate from publisher requirements. */
  localDecision: {
    evaluated: boolean;
    authorized: boolean;
    grantedAccess: readonly Access[];
    grantedOutputs: readonly PilotOutput[];
    missing: readonly string[];
    denialReason: string | null;
    profileDigest: string | null;
  };
  /** Evaluation evidence matched strictly against revision, effective config and profile. */
  evidence: {
    status: "verified" | "unverified";
    authorEvaluated: readonly EvaluationEvidenceRecord[];
    independentlyReproduced: readonly EvaluationEvidenceRecord[];
    rejected: readonly RejectedEvidence[];
    measuredCost: "unknown" | readonly { amount: number; unit: string }[];
    note: string;
  };
  /** Maintenance/directory records (always absent in offline private preview). */
  directory: {
    available: false;
    note: string;
  };
}
