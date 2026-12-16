/**
 * Effective capability intersection, host authorization checks and conversion
 * to an executable `ProcedureInstance`
 * ([ADR-0032](../../../docs/adr/ADR-0032-procedure-permissions.md)).
 */
import { ok } from "../../../plugin/shared/outcome.ts";
import { sha256 } from "../canonical.ts";
import { CEILINGS } from "../contract.ts";
import { type Access, currentAuthority, type Limits } from "../grants.ts";
import type { ProcedureInstance } from "../run.ts";
import {
  type EffectiveCapabilities,
  type ExecutableSettings,
  type HostPolicy,
  PILOT_CONTEXT_READERS,
  PILOT_OUTPUTS,
  type PilotOutput,
  type ResolvedProcedure,
  type ResolveOutcome,
  resolveFailed,
} from "./types.ts";

/** Check current host authorization before reading or showing a catalog package. */
export function checkSourceAuthorization(
  repository: string,
  revision: string,
  policy: HostPolicy | undefined,
  location: string,
): ResolveOutcome<true> {
  if (policy === undefined) return ok(true);
  if (policy.sourceAuthorization === undefined) {
    return resolveFailed(
      "unauthorized",
      `${location}: no host source authorization was supplied for ${repository}@${revision}`,
      { field: "uses", location },
    );
  }
  const decision = policy.sourceAuthorization.authorizeSource(
    repository,
    revision,
  );
  if (decision.allowed) return ok(true);
  return resolveFailed(
    "unauthorized",
    `${location}: host policy denied ${repository}@${revision}: ${decision.reason}`,
    { field: "uses", location },
  );
}

/** Build effective pilot ceilings (host policy may only tighten `CEILINGS`). */
export function resolveCeilings(
  policy: HostPolicy | undefined,
  location: string,
): ResolveOutcome<Limits> {
  const effective: Record<keyof Limits, number> = { ...CEILINGS };
  const overrides = policy?.ceilings;
  if (overrides === undefined) return ok(effective);
  for (const key of Object.keys(CEILINGS) as (keyof Limits)[]) {
    const val = overrides[key];
    if (val === undefined) continue;
    if (
      typeof val !== "number" ||
      !Number.isSafeInteger(val) ||
      val < 1 ||
      val > CEILINGS[key]
    ) {
      return resolveFailed(
        "unauthorized",
        `${location}: host ceiling ${key} (${String(val)}) must be between 1 and ${CEILINGS[key]}`,
        { field: `ceilings.${key}`, location },
      );
    }
    effective[key] = val;
  }
  return ok(effective);
}

/** Extract requested `Limits` from canonical `ExecutableSettings`. */
export function requestedLimitsOf(
  settings: ExecutableSettings,
): Partial<Limits> {
  const limits: Partial<Record<keyof Limits, number>> = {
    checkMs: settings.budget.checkTimeoutMs,
  };
  if (settings.agent !== null) limits.judgeMs = settings.budget.judgeTimeoutMs;
  if (settings.budget.inputTokens !== null) {
    limits.inputTokens = settings.budget.inputTokens;
  }
  if (settings.budget.outputTokens !== null) {
    limits.outputTokens = settings.budget.outputTokens;
  }
  if (settings.budget.procedureMicros !== null) {
    limits.procedureMicros = settings.budget.procedureMicros;
  }
  return limits;
}

/** Tighten every limit in `CEILINGS` against the host's effective ceilings. */
function tightenedLimitsOf(
  requested: Partial<Limits>,
  ceilings: Limits,
): Partial<Limits> {
  const out: Partial<Record<keyof Limits, number>> = {};
  for (const key of Object.keys(CEILINGS) as (keyof Limits)[]) {
    const req = requested[key];
    const ceil = ceilings[key];
    if (req !== undefined) {
      out[key] = Math.min(req, ceil);
    } else if (ceil < CEILINGS[key]) {
      out[key] = ceil;
    }
  }
  return out;
}

/** Enforce that requested limits do not relax the host/pilot ceilings before execution. */
export function enforceRequestedCeilings(
  requested: Partial<Limits>,
  ceilings: Limits,
  location: string,
): ResolveOutcome<true> {
  for (const key of Object.keys(ceilings) as (keyof Limits)[]) {
    const val = requested[key];
    if (val !== undefined && val > ceilings[key]) {
      return resolveFailed(
        "unauthorized",
        `${location}: requested ${key} (${val}) exceeds host ceiling (${ceilings[key]})`,
        { field: "budget", location },
      );
    }
  }
  return ok(true);
}

function intersectPolicyLists(
  settings: ExecutableSettings,
  requestedLimits: Partial<Limits>,
  policy: HostPolicy | undefined,
  ceilings: Limits,
): {
  grantedContext: readonly string[];
  grantedOutputs: readonly PilotOutput[];
  missing: string[];
} {
  const allowedReaders = new Set(
    policy?.allowedReaders ?? PILOT_CONTEXT_READERS,
  );
  const allowedOutputs = new Set<PilotOutput>(
    policy?.allowedOutputs ?? PILOT_OUTPUTS,
  );
  const missing: string[] = [];

  const grantedContext = settings.context.filter((reader) =>
    allowedReaders.has(reader),
  );
  for (const reader of settings.context) {
    if (!allowedReaders.has(reader)) missing.push(`context:${reader}`);
  }
  const grantedOutputs = settings.outputs.filter((out) =>
    allowedOutputs.has(out),
  );
  for (const out of settings.outputs) {
    if (!allowedOutputs.has(out)) missing.push(`output:${out}`);
  }
  for (const key of Object.keys(ceilings) as (keyof Limits)[]) {
    const val = requestedLimits[key];
    if (val !== undefined && val > ceilings[key])
      missing.push(`ceiling:${key}`);
  }
  return { grantedContext, grantedOutputs, missing };
}

function resolveHostGrant(
  repository: string,
  instanceId: string,
  settings: ExecutableSettings,
  requestedLimits: Partial<Limits>,
  ceilings: Limits,
  policy: HostPolicy | undefined,
): {
  grantedAccess: readonly Access[];
  grantedProfile: string | null;
  grantedLimits: Limits | null;
  hostBinding: string | null;
  missing: string[];
  denialReason: string | null;
} {
  if (policy?.grants === undefined) {
    const missing = settings.access.map((acc) => `access:${acc}`);
    if (settings.agent !== null) {
      missing.push(`profile:${settings.agent.profile}`);
    }
    return {
      grantedAccess: [],
      grantedProfile: null,
      grantedLimits: null,
      hostBinding: null,
      missing,
      denialReason: "no host grants were supplied for this session",
    };
  }
  const authority = currentAuthority(
    {
      repository,
      instance: instanceId,
      access: settings.access,
      profile: settings.agent?.profile,
      limits: tightenedLimitsOf(requestedLimits, ceilings),
    },
    policy.grants,
  );
  if (!authority.ok) {
    const missing = settings.access.map((acc) => `access:${acc}`);
    if (settings.agent !== null) {
      missing.push(`profile:${settings.agent.profile}`);
    }
    return {
      grantedAccess: [],
      grantedProfile: null,
      grantedLimits: null,
      hostBinding: null,
      missing,
      denialReason: authority.failure.reason,
    };
  }
  return {
    grantedAccess: [...settings.access],
    grantedProfile: settings.agent === null ? null : authority.value.profile,
    grantedLimits: authority.value.limits,
    hostBinding: authority.value.binding,
    missing: [],
    denialReason: null,
  };
}

/** Intersect requested capabilities with repository policy, current host grants and runner confinement. */
export function evaluateCapabilities(input: {
  repository: string;
  instanceId: string;
  settings: ExecutableSettings;
  policy?: HostPolicy | undefined;
  ceilings: Limits;
}): EffectiveCapabilities {
  const { repository, instanceId, settings, policy, ceilings } = input;
  const requestedLimits = requestedLimitsOf(settings);
  const policyCheck = intersectPolicyLists(
    settings,
    requestedLimits,
    policy,
    ceilings,
  );
  const hostCheck = resolveHostGrant(
    repository,
    instanceId,
    settings,
    requestedLimits,
    ceilings,
    policy,
  );
  const missing = [...policyCheck.missing, ...hostCheck.missing];
  let denialReason = hostCheck.denialReason;
  // ADR-0032 §3: fail closed unless confinement has been explicitly verified.
  if (policy?.runnerConfined !== true) {
    missing.push("runner:confinement");
    denialReason ??= "runner confinement has not been verified on this host";
  }

  return {
    requested: {
      access: [...settings.access],
      outputs: [...settings.outputs],
      context: [...settings.context],
      agentProfile: settings.agent?.profile ?? null,
      limits: requestedLimits,
    },
    granted: {
      access: hostCheck.grantedAccess,
      outputs: policyCheck.grantedOutputs,
      context: policyCheck.grantedContext,
      agentProfile: hostCheck.grantedProfile,
      limits: hostCheck.grantedLimits,
      hostBinding: hostCheck.hostBinding,
    },
    missing,
    authorized: missing.length === 0 && denialReason === null,
    denialReason,
  };
}

/** Convert an authorized `ResolvedProcedure` into `tools/procedures/run.ts`'s `ProcedureInstance`. */
export function toProcedureInstance(
  resolved: ResolvedProcedure,
): ResolveOutcome<ProcedureInstance> {
  if (!resolved.capabilities.authorized) {
    return resolveFailed(
      "unauthorized",
      `procedure ${resolved.id} is not authorized to run: ${resolved.capabilities.denialReason ?? resolved.capabilities.missing.join(", ")}`,
    );
  }
  if (resolved.executableAssets.instructions === null) {
    return resolveFailed(
      "invalid-type",
      `procedure ${resolved.id} has no judge instructions for paired replay`,
    );
  }
  const allAssets = [
    ...resolved.executableAssets.program,
    resolved.executableAssets.instructions,
  ];
  for (const file of allAssets) {
    if (sha256(file.bytes) !== file.sha256) {
      return resolveFailed(
        "tampered",
        `staged asset ${file.path} no longer matches its recorded SHA-256 digest`,
      );
    }
  }

  const parameters: Record<string, unknown> = {
    ...resolved.requested.executableSettings.parameters,
  };
  if (resolved.contract.pathsFromParam !== null) {
    parameters[resolved.contract.pathsFromParam] = [
      ...resolved.requested.executableSettings.selection.paths,
    ];
  }

  return ok({
    id: resolved.id,
    repository: resolved.repository,
    access: [...resolved.capabilities.granted.access],
    profile: resolved.capabilities.granted.agentProfile,
    program: [
      { ...resolved.executableAssets.program[0] },
      ...resolved.executableAssets.program.slice(1).map((f) => ({ ...f })),
    ],
    instructions: { ...resolved.executableAssets.instructions },
    parameters,
    selection: {
      source: resolved.requested.executableSettings.selection.source,
      paths: [...resolved.requested.executableSettings.selection.paths],
    },
    limits:
      resolved.capabilities.granted.limits === null
        ? { ...resolved.capabilities.requested.limits }
        : { ...resolved.capabilities.granted.limits },
  });
}
