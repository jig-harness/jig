// Scope: host-level agent client update orchestration: fetch verified candidate
// into a new versioned folder, run the 4-part check suite, atomically switch
// between attempts, record refusals (skipping retries until a newer version
// appears or --force is given), one-command rollback, and age-based pruning
// that never removes the active version, rollback target or any in-flight
// attempt's version.
import { existsSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import type { Environment } from "../agent-env.ts";
import {
  installationRevision,
  type Place,
  readInstalled,
} from "../installed.ts";
import type { InstallationRecord, InstalledTool } from "../record.ts";
import { errorName, ok, type Outcome, refuse } from "../refusal.ts";
import { exclusiveInstallLock } from "../shared/gc-lock.ts";
import { now } from "../time.ts";
import type { ToolId } from "../tools.ts";
import { checkCandidate } from "./check.ts";
import { fetchClientCandidate, type PublisherSources } from "./fetch.ts";
import { cleanStagingDirs, withClientLock } from "./lock.ts";
import {
  type AdoptionDecision,
  adoptionDecision,
  appendCheckResult,
  CLIENT_CONTRACT_REVISION,
  readCheckResults,
} from "./results.ts";
import {
  activeAttemptPins,
  type DiscardCandidateTarget,
  discardUnkeptCandidate,
  isManagedVersionDir,
  readAttemptClientVersions,
  readClientState,
  reconcileToolState,
  resolveToolClientVersion,
  switchInstallationTool,
  validateClientState,
  verifyExecutableLayout,
  type WriteClientStateResult,
  writeClientState,
  writeClientStateDetailed,
} from "./state.ts";
import {
  type AttemptClientVersion,
  type ClientCheckName,
  type ClientState,
  CLIENT_VERSION_RE,
  DEFAULT_PRUNE_DAYS,
  type KeptVersion,
  MS_PER_DAY,
  type RefusedUpdate,
  type ToolClientState,
} from "./types.ts";

export interface UpdateClientsOptions {
  readonly home: string;
  readonly place: Place;
  readonly tools?: readonly ToolId[] | undefined;
  readonly requestedVersion?: string | undefined;
  readonly force?: boolean | undefined;
  readonly pruneDays?: number | undefined;
  readonly env: Environment;
  readonly accountsByTool?:
    | Readonly<Partial<Record<ToolId, readonly Environment[]>>>
    | undefined;
  readonly platform?: string | undefined;
  readonly allowLoopbackSource?: boolean | undefined;
  readonly sources?: PublisherSources | undefined;
  readonly timeoutMs?: number | undefined;
  readonly installLockRoot?: string | undefined;
}

export interface ToolUpdateResult {
  readonly tool: ToolId;
  readonly status:
    | "updated"
    | "up-to-date"
    | "refused"
    | "skipped-refused"
    | "skipped-uninstalled";
  readonly version?: string;
  readonly previousVersion?: string;
  readonly check?: ClientCheckName | "fetch" | "verify" | "switch" | "result";
  readonly reason: string;
}

export interface UpdateClientsSummary {
  readonly results: readonly ToolUpdateResult[];
  readonly pruned: readonly {
    readonly tool: ToolId;
    readonly version: string;
    readonly dir: string;
  }[];
}

export interface RollbackOptions {
  readonly home: string;
  readonly place: Place;
  readonly tool: ToolId;
  readonly targetVersion?: string | undefined;
  readonly installLockRoot?: string | undefined;
}

export interface RollbackResult {
  readonly tool: ToolId;
  readonly version: string;
  readonly previousVersion?: string | undefined;
  readonly program: string;
}

export interface PruneOptions {
  readonly pruneDays?: number | undefined;
  readonly tools?: readonly ToolId[] | undefined;
  readonly nowMs?: number | undefined;
  readonly installLockRoot?: string | undefined;
}

export interface PrunedEntry {
  readonly tool: ToolId;
  readonly version: string;
  readonly dir: string;
}

export interface ClientToolReport {
  readonly tool: ToolId;
  readonly activeVersion?: string | undefined;
  readonly activeProgram: string;
  readonly activeDigest: string;
  readonly rollbackVersion?: string | undefined;
  readonly keptVersions: readonly string[];
  readonly refused?: RefusedUpdate | undefined;
}

export interface ClientReport {
  readonly pruneDays: number;
  readonly tools: readonly ClientToolReport[];
  readonly recentAttempts: readonly AttemptClientVersion[];
}

function updateStateEntry(
  state: ClientState,
  tool: ToolId,
  next: ToolClientState,
  pruneDays?: number,
): ClientState {
  return {
    ...state,
    ...(pruneDays === undefined ? {} : { pruneDays }),
    tools: { ...state.tools, [tool]: next },
  };
}

function keptWith(
  kept: readonly KeptVersion[],
  entry: KeptVersion,
): KeptVersion[] {
  return [...kept.filter((item) => item.dir !== entry.dir), entry];
}

/** Records a failed candidate check in `state.json` and discards its managed directory. */
async function recordFailedCandidate(
  options: Pick<UpdateClientsOptions, "home" | "place" | "installLockRoot">,
  toolId: ToolId,
  candVersion: string,
  candDir: string | undefined,
  activeDir: string,
  reconciled: ToolClientState,
  state: ClientState,
  check: ClientCheckName | "fetch" | "verify",
  reason: string,
  expected?: DiscardCandidateTarget,
): Promise<
  Outcome<{
    readonly result: ToolUpdateResult;
    readonly nextState: ClientState;
  }>
> {
  if (candDir !== undefined) {
    await discardUnkeptCandidate(
      options.home,
      options.place,
      toolId,
      candDir,
      activeDir,
      reconciled.kept,
      options.installLockRoot,
      expected,
    );
  }
  const refused: RefusedUpdate = {
    version: candVersion,
    check,
    reason,
    atMs: now(),
  };
  const nextState = updateStateEntry(state, toolId, { ...reconciled, refused });
  const saved = writeClientState(options.home, nextState);
  if (!saved.ok) return saved;
  return ok({
    result: {
      tool: toolId,
      status: "refused",
      version: candVersion,
      check,
      reason,
    },
    nextState,
  });
}

/** Restores `previous` after a pre-publication `state.json` write failure only if `installation.json` still matches `switchedRevision` and on-disk state was not published. */
async function revertFailedStateWrite(
  options: Pick<UpdateClientsOptions, "home" | "place" | "installLockRoot">,
  toolId: ToolId,
  previous: KeptVersion | undefined,
  nextActiveDir: string,
  switchedRevision: string,
  saved: Extract<WriteClientStateResult, { ok: false }>,
): Promise<Extract<Outcome<never>, { ok: false }>> {
  const onDisk = readClientState(options.home);
  const alreadyPublished =
    saved.published ||
    (onDisk.ok && onDisk.value.tools[toolId]?.active?.dir === nextActiveDir);
  if (alreadyPublished) return refuse(saved.code, saved.reason);
  if (previous === undefined) return refuse(saved.code, saved.reason);
  const reverted = await switchInstallationTool(
    options.place,
    toolId,
    {
      program: previous.program,
      programDigest: previous.programDigest,
      version: previous.version,
      ...(previous.helperDigests === undefined
        ? {}
        : { helperDigests: previous.helperDigests }),
    },
    {
      expectedRevision: switchedRevision,
      installLockRoot: options.installLockRoot,
    },
  );
  if (reverted.ok) return refuse(saved.code, saved.reason);
  return refuse(
    saved.code,
    `${saved.reason}; rollback left newer installation untouched (${reverted.reason})`,
  );
}

/** Commits a verified candidate switch to `installation.json` and `state.json`, propagating persistence errors. */
async function commitVerifiedCandidate(
  options: UpdateClientsOptions,
  toolId: ToolId,
  cand: {
    readonly version: string;
    readonly dir: string;
    readonly program: string;
    readonly programDigest: string;
    readonly helperDigests?: KeptVersion["helperDigests"] | undefined;
    readonly installedAtMs: number;
    readonly verification: KeptVersion["verification"];
  },
  reconciled: ToolClientState,
  state: ClientState,
  expectedRevision: string,
): Promise<
  Outcome<{
    readonly result: ToolUpdateResult;
    readonly nextState: ClientState;
  }>
> {
  const activatedAt = now();
  const nextActive: KeptVersion = {
    version: cand.version,
    dir: cand.dir,
    program: cand.program,
    programDigest: cand.programDigest,
    installedAtMs: cand.installedAtMs,
    lastActiveAtMs: activatedAt,
    ...(cand.helperDigests === undefined
      ? {}
      : { helperDigests: cand.helperDigests }),
    verification: cand.verification,
  };
  const previous = reconciled.active;
  let kept = keptWith(reconciled.kept, nextActive);
  if (previous !== undefined)
    kept = keptWith(kept, { ...previous, lastActiveAtMs: activatedAt });
  const updatedToolState: ToolClientState = {
    active: nextActive,
    ...(previous === undefined || previous.dir === nextActive.dir
      ? {}
      : { previous }),
    kept,
  };
  const nextState = updateStateEntry(state, toolId, updatedToolState);
  const validState = validateClientState(nextState);
  if (!validState.ok) return validState;
  // Both clients are on record before the switch, so a run killed right after
  // it, or one that cannot write any more, still knows the way back.
  const before = updateStateEntry(state, toolId, { ...reconciled, kept });
  const prepared = writeClientState(options.home, before);
  if (!prepared.ok) return prepared;

  const switched = await switchInstallationTool(
    options.place,
    toolId,
    {
      program: cand.program,
      programDigest: cand.programDigest,
      version: cand.version,
      ...(cand.helperDigests === undefined
        ? {}
        : { helperDigests: cand.helperDigests }),
    },
    { expectedRevision, installLockRoot: options.installLockRoot },
  );
  if (!switched.ok) {
    return ok({
      result: {
        tool: toolId,
        status: "refused",
        version: cand.version,
        check: "switch",
        reason: switched.reason,
      },
      nextState: before,
    });
  }
  const saved = writeClientStateDetailed(options.home, nextState);
  if (!saved.ok) {
    return revertFailedStateWrite(
      options,
      toolId,
      previous,
      nextActive.dir,
      installationRevision(switched.value.updated),
      saved,
    );
  }
  return ok({
    result: {
      tool: toolId,
      status: "updated",
      version: cand.version,
      ...(previous === undefined ? {} : { previousVersion: previous.version }),
      reason: `switched ${toolId} to ${cand.version}`,
    },
    nextState,
  });
}

/** Handles a failed publisher fetch or verification, persisting refusal memory when version is known. */
async function handleFetchFailure(
  options: Pick<
    UpdateClientsOptions,
    "home" | "place" | "force" | "installLockRoot"
  >,
  toolId: ToolId,
  activeDir: string,
  reconciled: ToolClientState,
  nextState: ClientState,
  failed: {
    readonly code: string;
    readonly reason: string;
    readonly version?: string | undefined;
  },
): Promise<
  Outcome<{
    readonly result: ToolUpdateResult;
    readonly nextState: ClientState;
  }>
> {
  const check =
    failed.code === "authority-unverified" ||
    failed.code === "version-incompatible"
      ? "verify"
      : "fetch";
  const version =
    failed.version !== undefined && CLIENT_VERSION_RE.test(failed.version)
      ? failed.version
      : undefined;
  if (
    !options.force &&
    version !== undefined &&
    reconciled.refused?.version === version &&
    reconciled.refused.check !== "fetch"
  ) {
    return ok({
      result: {
        tool: toolId,
        status: "skipped-refused",
        version,
        check: reconciled.refused.check,
        reason: `version ${version} was previously refused (${reconciled.refused.check}: ${reconciled.refused.reason}); pass --force to retry`,
      },
      nextState,
    });
  }
  if (version !== undefined) {
    return await recordFailedCandidate(
      options,
      toolId,
      version,
      undefined,
      activeDir,
      reconciled,
      nextState,
      check,
      failed.reason,
    );
  }
  return ok({
    result: {
      tool: toolId,
      status: "refused",
      check,
      reason: failed.reason,
    },
    nextState,
  });
}

/** Whether `offered` is an older release than `current`; false when either is not a plain version. */
function isOlder(offered: string, current: string | undefined): boolean {
  const [a, b] = [offered, current ?? ""].map((version) =>
    /^(\d+)\.(\d+)\.(\d+)/.exec(version)?.slice(1).map(Number),
  );
  if (a === undefined || b === undefined) return false;
  const at = a.findIndex((part, index) => part !== b[index]);
  return at >= 0 && (a[at] ?? 0) < (b[at] ?? 0);
}

/**
 * Records a candidate's check result and decides from the record whether it
 * may be adopted: only a passing result for this exact artifact, target and
 * contract revision adopts. A result that cannot be recorded holds it.
 */
function recordCheckResult(
  options: Pick<UpdateClientsOptions, "home" | "platform" | "place">,
  toolId: ToolId,
  cand: Pick<KeptVersion, "version" | "programDigest" | "verification">,
  checked: Awaited<ReturnType<typeof checkCandidate>>,
): AdoptionDecision {
  const artifact = {
    tool: toolId,
    version: cand.version,
    programDigest: cand.programDigest,
    target: options.platform ?? options.place.running.platform,
    contractRevision: CLIENT_CONTRACT_REVISION,
  };
  const recorded = appendCheckResult(options.home, {
    ...artifact,
    source: cand.verification.source,
    checkedAtMs: now(),
    ...(checked.ok
      ? { outcome: "pass" as const }
      : {
          outcome: "fail" as const,
          failedCheck: checked.check,
          reason: checked.reason,
        }),
  });
  return recorded.ok
    ? adoptionDecision(readCheckResults(options.home), artifact)
    : {
        adopt: false,
        reason: `no check result for ${toolId} ${cand.version}: ${recorded.reason}`,
      };
}

/** The answer for a passed candidate held because no applicable passing result is on record; no refusal is kept, so the next run tries again. */
function heldWithoutResult(
  toolId: ToolId,
  version: string,
  decision: { readonly reason: string },
): ToolUpdateResult {
  return {
    tool: toolId,
    status: "refused",
    version,
    check: "result",
    reason: decision.reason,
  };
}

/** Updates one installed tool: fetch, verify, check, and switch atomically on pass. */
async function updateOneTool(
  tool: InstalledTool,
  record: InstallationRecord,
  state: ClientState,
  options: UpdateClientsOptions,
): Promise<
  Outcome<{
    readonly result: ToolUpdateResult;
    readonly nextState: ClientState;
  }>
> {
  const reconciled = reconcileToolState(state.tools[tool.id], tool);
  const nextState = updateStateEntry(
    state,
    tool.id,
    reconciled,
    options.pruneDays,
  );
  const activeDir = reconciled.active?.dir ?? dirname(tool.program);

  const fetched = await fetchClientCandidate({
    tool: tool.id,
    home: options.home,
    platform: options.platform ?? options.place.running.platform,
    requestedVersion: options.requestedVersion,
    allowLoopbackSource: options.allowLoopbackSource,
    sources: options.sources,
    timeoutMs: options.timeoutMs,
  });
  if (!fetched.ok) {
    return await handleFetchFailure(
      options,
      tool.id,
      activeDir,
      reconciled,
      nextState,
      fetched,
    );
  }
  const cand = fetched.value;
  const currentVersion =
    reconciled.active?.version ?? resolveToolClientVersion(tool);
  if (
    cand.program === tool.program &&
    cand.programDigest === tool.programDigest &&
    currentVersion === cand.version
  ) {
    return ok({
      result: {
        tool: tool.id,
        status: "up-to-date",
        version: cand.version,
        reason: `${tool.id} is already on ${cand.version}`,
      },
      nextState,
    });
  }
  const discard = () =>
    discardUnkeptCandidate(
      options.home,
      options.place,
      tool.id,
      cand.dir,
      reconciled.active?.dir,
      reconciled.kept,
      options.installLockRoot,
      {
        version: cand.version,
        program: cand.program,
        programDigest: cand.programDigest,
      },
    );
  // A signature or checksum says who made a client, not that it is the newest:
  // an old release with a known hole passes both.
  if (
    !options.force &&
    options.requestedVersion === undefined &&
    isOlder(cand.version, currentVersion)
  ) {
    await discard();
    return ok({
      result: {
        tool: tool.id,
        status: "refused",
        version: cand.version,
        check: "verify",
        reason: `the publisher offers ${cand.version}, older than ${currentVersion} in use; pass --version ${cand.version} to go back`,
      },
      nextState,
    });
  }
  if (
    !options.force &&
    reconciled.refused?.version === cand.version &&
    reconciled.refused.check !== "fetch"
  ) {
    await discard();
    return ok({
      result: {
        tool: tool.id,
        status: "skipped-refused",
        version: cand.version,
        check: reconciled.refused.check,
        reason: `version ${cand.version} was previously refused (${reconciled.refused.check}: ${reconciled.refused.reason}); pass --force to retry`,
      },
      nextState,
    });
  }

  const checked = await checkCandidate({
    tool: tool.id,
    version: cand.version,
    program: cand.program,
    pluginRoot: record.plugin.path,
    harnessPath: record.harness.path,
    forges: record.forges,
    env: options.env,
    accounts: options.accountsByTool?.[tool.id],
    activeDir,
    timeoutMs: options.timeoutMs,
  });
  const decision = recordCheckResult(options, tool.id, cand, checked);
  if (!checked.ok) {
    return await recordFailedCandidate(
      options,
      tool.id,
      cand.version,
      cand.dir,
      activeDir,
      reconciled,
      nextState,
      checked.check,
      checked.reason,
      {
        version: cand.version,
        program: cand.program,
        programDigest: cand.programDigest,
      },
    );
  }
  if (!decision.adopt) {
    await discard();
    return ok({
      result: heldWithoutResult(tool.id, cand.version, decision),
      nextState,
    });
  }
  return commitVerifiedCandidate(
    options,
    tool.id,
    cand,
    reconciled,
    nextState,
    installationRevision(record),
  );
}

/** Prunes one tool's expired kept versions while protecting active, rollback, unmanaged and in-flight versions. */
function pruneToolEntries(
  home: string,
  toolId: ToolId,
  installedTool: InstalledTool | undefined,
  entry: ToolClientState,
  inFlight: { readonly digests: Set<string>; readonly versions: Set<string> },
  cutoffMs: number,
): Outcome<{
  readonly pruned: PrunedEntry[];
  readonly nextEntry: ToolClientState;
}> {
  const reconciled =
    installedTool === undefined
      ? entry
      : reconcileToolState(entry, installedTool);
  const protectedDirs = new Set<string>();
  if (installedTool !== undefined) {
    protectedDirs.add(dirname(installedTool.program));
    protectedDirs.add(dirname(dirname(installedTool.program)));
  }
  if (reconciled.active !== undefined) protectedDirs.add(reconciled.active.dir);
  if (reconciled.previous !== undefined)
    protectedDirs.add(reconciled.previous.dir);

  const remaining: KeptVersion[] = [];
  const pruned: PrunedEntry[] = [];
  for (const kept of reconciled.kept) {
    const isProtected =
      protectedDirs.has(kept.dir) ||
      inFlight.digests.has(kept.programDigest) ||
      inFlight.versions.has(`${toolId}:${kept.version}`);
    const ageAnchor = kept.lastActiveAtMs ?? kept.installedAtMs;
    if (isProtected || ageAnchor > cutoffMs) {
      remaining.push(kept);
      continue;
    }
    if (isManagedVersionDir(home, toolId, kept.dir)) {
      try {
        rmSync(kept.dir, { recursive: true, force: true });
      } catch (error) {
        return refuse(
          "dependency-unavailable",
          `cannot prune ${kept.dir} (${errorName(error)})`,
        );
      }
      pruned.push({ tool: toolId, version: kept.version, dir: kept.dir });
    }
  }
  return ok({ pruned, nextEntry: { ...reconciled, kept: remaining } });
}

/** Prunes kept versions older than `pruneDays` under `exclusiveInstallLock` so no install can activate a version being deleted. */
async function pruneUnderLock(
  home: string,
  place: Place,
  state: ClientState,
  options: PruneOptions,
): Promise<
  Outcome<{
    readonly pruned: readonly PrunedEntry[];
    readonly nextState: ClientState;
  }>
> {
  try {
    return await exclusiveInstallLock(async () => {
      const latestInstalled = readInstalled(place);
      if (!latestInstalled.ok) return latestInstalled;
      const record = latestInstalled.value.record;
      const days = options.pruneDays ?? state.pruneDays ?? DEFAULT_PRUNE_DAYS;
      const cutoffMs = (options.nowMs ?? now()) - days * MS_PER_DAY;
      const inFlight = activeAttemptPins(home, place.recordPath);
      if (!inFlight.ok) return inFlight;
      const pruned: PrunedEntry[] = [];
      let nextState: ClientState = { ...state, pruneDays: days };

      const targetTools =
        options.tools !== undefined && options.tools.length > 0
          ? options.tools
          : (Object.keys(state.tools) as ToolId[]);

      for (const toolId of targetTools) {
        const entry = state.tools[toolId];
        if (entry === undefined) continue;
        const step = pruneToolEntries(
          home,
          toolId,
          record.tools.find((t) => t.id === toolId),
          entry,
          inFlight.value,
          cutoffMs,
        );
        if (!step.ok) return step;
        pruned.push(...step.value.pruned);
        nextState = updateStateEntry(nextState, toolId, step.value.nextEntry);
      }

      const saved = writeClientState(home, nextState);
      if (!saved.ok) return saved;
      return ok({ pruned, nextState });
    }, options.installLockRoot);
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `cannot lock installation record for client pruning (${errorName(error)})`,
    );
  }
}

/** Runs one complete host client update + prune pass under the exclusive timer lock. */
export async function updateClients(
  options: UpdateClientsOptions,
): Promise<Outcome<UpdateClientsSummary>> {
  const locked = await withClientLock(options.home, async () => {
    cleanStagingDirs(options.home);
    const installed = readInstalled(options.place);
    if (!installed.ok) return installed;
    const stateRead = readClientState(options.home);
    if (!stateRead.ok) return stateRead;

    let state = stateRead.value;
    const selected: readonly ToolId[] =
      options.tools !== undefined && options.tools.length > 0
        ? options.tools
        : installed.value.record.tools.map((t) => t.id);

    const results: ToolUpdateResult[] = [];
    for (const toolId of selected) {
      const currentInstalled = readInstalled(options.place);
      if (!currentInstalled.ok) return currentInstalled;
      const tool = currentInstalled.value.record.tools.find(
        (t) => t.id === toolId,
      );
      if (tool === undefined) {
        results.push({
          tool: toolId,
          status: "skipped-uninstalled",
          reason: `${toolId} is not installed in ${options.place.recordPath}`,
        });
        continue;
      }
      const step = await updateOneTool(
        tool,
        currentInstalled.value.record,
        state,
        options,
      );
      if (!step.ok) return step;
      results.push(step.value.result);
      state = step.value.nextState;
    }

    const pruned = await pruneUnderLock(options.home, options.place, state, {
      pruneDays: options.pruneDays,
      installLockRoot: options.installLockRoot,
    });
    if (!pruned.ok) return pruned;
    return ok({ results, pruned: pruned.value.pruned });
  });
  return locked.ok ? locked.value : locked;
}

/** Resolves and digest-verifies the target rollback version for `options.tool`. */
function verifyRollbackTarget(
  reconciled: ToolClientState,
  options: RollbackOptions,
): Outcome<KeptVersion> {
  const target =
    options.targetVersion === undefined
      ? reconciled.previous
      : reconciled.kept.find((k) => k.version === options.targetVersion);
  if (target === undefined)
    return refuse(
      "invalid-request",
      options.targetVersion === undefined
        ? `no kept rollback version is recorded for ${options.tool}`
        : `version ${options.targetVersion} is not among kept versions for ${options.tool}`,
    );
  if (!existsSync(target.program))
    return refuse(
      "dependency-unavailable",
      `rollback target ${target.program} is missing from disk`,
    );
  const verifiedLayout = verifyExecutableLayout(options.tool, target);
  if (!verifiedLayout.ok) return verifiedLayout;
  return ok(target);
}

/** What the next run must not install: the version a person just left, unless they went on to a newer one. */
function refusedAfterRollback(
  { active, refused }: ToolClientState,
  target: KeptVersion,
  atMs: number,
): Pick<ToolClientState, "refused"> {
  if (
    active === undefined ||
    active.version === target.version ||
    isOlder(active.version, target.version)
  )
    return refused === undefined ? {} : { refused };
  // A newer version that failed its check stays refused: the publisher offers that one.
  if (refused !== undefined && isOlder(active.version, refused.version))
    return { refused };
  return {
    refused: {
      version: active.version,
      check: "switch",
      reason: `rolled back to ${target.version}`,
      atMs,
    },
  };
}

/** One-command rollback to the kept previous version (or an explicit `--to <version>`). */
export async function rollbackClient(
  options: RollbackOptions,
): Promise<Outcome<RollbackResult>> {
  const locked = await withClientLock(options.home, async () => {
    const installed = readInstalled(options.place);
    if (!installed.ok) return installed;
    const tool = installed.value.record.tools.find(
      (t) => t.id === options.tool,
    );
    if (tool === undefined)
      return refuse(
        "invalid-request",
        `${options.tool} is not installed in ${options.place.recordPath}`,
      );
    const stateRead = readClientState(options.home);
    if (!stateRead.ok) return stateRead;
    const reconciled = reconcileToolState(
      stateRead.value.tools[options.tool],
      tool,
    );
    const verified = verifyRollbackTarget(reconciled, options);
    if (!verified.ok) return verified;
    const target = verified.value;
    const at = now();
    const refusedAfter = refusedAfterRollback(reconciled, target, at);
    // On record before the switch, so that a rollback killed right after it stands.
    const prepared = writeClientState(
      options.home,
      updateStateEntry(stateRead.value, options.tool, {
        ...reconciled,
        ...refusedAfter,
      }),
    );
    if (!prepared.ok) return prepared;
    const switched = await switchInstallationTool(
      options.place,
      options.tool,
      {
        program: target.program,
        programDigest: target.programDigest,
        version: target.version,
        ...(target.helperDigests === undefined
          ? {}
          : { helperDigests: target.helperDigests }),
      },
      {
        expectedRevision: installationRevision(installed.value.record),
        installLockRoot: options.installLockRoot,
      },
    );
    if (!switched.ok) return switched;

    const prevActive = reconciled.active;
    const nextActive: KeptVersion = { ...target, lastActiveAtMs: at };
    const nextToolState: ToolClientState = {
      active: nextActive,
      ...(prevActive === undefined || prevActive.dir === nextActive.dir
        ? {}
        : { previous: { ...prevActive, lastActiveAtMs: at } }),
      kept: keptWith(reconciled.kept, nextActive),
      ...refusedAfter,
    };
    const nextState = updateStateEntry(
      stateRead.value,
      options.tool,
      nextToolState,
    );
    const saved = writeClientState(options.home, nextState);
    if (!saved.ok) return saved;
    return ok({
      tool: options.tool,
      version: target.version,
      ...(prevActive === undefined
        ? {}
        : { previousVersion: prevActive.version }),
      program: target.program,
    });
  });
  return locked.ok ? locked.value : locked;
}

/** Prunes old kept client versions under the exclusive lock. */
export async function pruneClientVersions(
  home: string,
  place: Place,
  options: PruneOptions = {},
): Promise<Outcome<readonly PrunedEntry[]>> {
  const locked = await withClientLock(home, async () => {
    const stateRead = readClientState(home);
    if (!stateRead.ok) return stateRead;
    const res = await pruneUnderLock(home, place, stateRead.value, options);
    return res.ok ? ok(res.value.pruned) : res;
  });
  return locked.ok ? locked.value : locked;
}

/** Reads the structured status & refusal report ready for CLI and dispatcher/dashboard consumers. */
export function readClientReport(
  home: string,
  place: Place,
): Outcome<ClientReport> {
  const installed = readInstalled(place);
  if (!installed.ok) return installed;
  const stateRead = readClientState(home);
  if (!stateRead.ok) return stateRead;
  const state = stateRead.value;
  const tools: ClientToolReport[] = installed.value.record.tools.map((tool) => {
    const reconciled = reconcileToolState(state.tools[tool.id], tool);
    return {
      tool: tool.id,
      activeVersion:
        reconciled.active?.version ?? resolveToolClientVersion(tool),
      activeProgram: tool.program,
      activeDigest: tool.programDigest,
      ...(reconciled.previous === undefined
        ? {}
        : { rollbackVersion: reconciled.previous.version }),
      keptVersions: reconciled.kept.map((k) => k.version),
      ...(reconciled.refused === undefined
        ? {}
        : { refused: reconciled.refused }),
    };
  });
  return ok({
    pruneDays: state.pruneDays,
    tools,
    recentAttempts: readAttemptClientVersions(home, 20),
  });
}
