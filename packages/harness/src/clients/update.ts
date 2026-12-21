// Scope: host-level agent client update orchestration: fetch verified candidate
// into a new versioned folder, run the 4-part check suite, atomically switch
// between attempts, record refusals (skipping retries until a newer version
// appears or --force is given), one-command rollback, and age-based pruning
// that never removes the active version, rollback target or any in-flight
// attempt's version.
import { existsSync, readdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Environment } from "../agent-env.ts";
import { attemptsDir, idOfFile, readAttempt } from "../attempts.ts";
import { type Place, programDigest, readInstalled } from "../installed.ts";
import type { InstallationRecord, InstalledTool } from "../record.ts";
import { errorName, ok, type Outcome, refuse } from "../refusal.ts";
import { now } from "../time.ts";
import type { ToolId } from "../tools.ts";
import { checkCandidate } from "./check.ts";
import { fetchClientCandidate, type PublisherSources } from "./fetch.ts";
import { cleanStagingDirs, withClientLock } from "./lock.ts";
import {
  readAttemptClientVersions,
  readClientState,
  reconcileToolState,
  resolveToolClientVersion,
  switchInstallationTool,
  writeClientState,
} from "./state.ts";
import {
  type AttemptClientVersion,
  type ClientCheckName,
  type ClientState,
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
  readonly check?: ClientCheckName | "fetch" | "verify" | "switch";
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

/** Collects program digests and versions referenced by any active attempt record on disk. */
function activeAttemptPins(recordPath: string): {
  readonly digests: Set<string>;
  readonly versions: Set<string>;
} {
  const digests = new Set<string>();
  const versions = new Set<string>();
  const dir = attemptsDir(recordPath);
  if (!existsSync(dir)) return { digests, versions };
  for (const name of readdirSync(dir)) {
    if (idOfFile(name) === undefined) continue;
    const read = readAttempt(join(dir, name));
    if (!read.ok || read.value === undefined) continue;
    if (read.value.programDigest !== undefined)
      digests.add(read.value.programDigest);
    if (
      read.value.clientTool !== undefined &&
      read.value.clientVersion !== undefined
    )
      versions.add(`${read.value.clientTool}:${read.value.clientVersion}`);
  }
  return { digests, versions };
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

/** Removes a freshly fetched candidate directory unless it is active or kept. */
function discardUnkeptCandidate(
  dir: string,
  activeDir: string | undefined,
  kept: readonly KeptVersion[],
): void {
  if (dir !== activeDir && !kept.some((k) => k.dir === dir))
    rmSync(dir, { recursive: true, force: true });
}

/** Records a failed candidate check in `state.json` and discards its directory. */
function recordFailedCandidate(
  home: string,
  toolId: ToolId,
  candVersion: string,
  candDir: string,
  activeDir: string,
  reconciled: ToolClientState,
  state: ClientState,
  check: ClientCheckName,
  reason: string,
): { readonly result: ToolUpdateResult; readonly nextState: ClientState } {
  discardUnkeptCandidate(candDir, activeDir, reconciled.kept);
  const refused: RefusedUpdate = {
    version: candVersion,
    check,
    reason,
    atMs: now(),
  };
  const nextState = updateStateEntry(state, toolId, { ...reconciled, refused });
  writeClientState(home, nextState);
  return {
    result: {
      tool: toolId,
      status: "refused",
      version: candVersion,
      check,
      reason,
    },
    nextState,
  };
}

/** Commits a verified candidate switch to `installation.json` and `state.json`. */
function commitVerifiedCandidate(
  options: UpdateClientsOptions,
  toolId: ToolId,
  cand: {
    readonly version: string;
    readonly dir: string;
    readonly program: string;
    readonly programDigest: string;
    readonly installedAtMs: number;
    readonly verification: KeptVersion["verification"];
  },
  reconciled: ToolClientState,
  state: ClientState,
): { readonly result: ToolUpdateResult; readonly nextState: ClientState } {
  const switched = switchInstallationTool(options.place, toolId, {
    program: cand.program,
    programDigest: cand.programDigest,
    version: cand.version,
  });
  if (!switched.ok) {
    return {
      result: {
        tool: toolId,
        status: "refused",
        version: cand.version,
        check: "switch",
        reason: switched.reason,
      },
      nextState: state,
    };
  }
  const activatedAt = now();
  const nextActive: KeptVersion = {
    version: cand.version,
    dir: cand.dir,
    program: cand.program,
    programDigest: cand.programDigest,
    installedAtMs: cand.installedAtMs,
    lastActiveAtMs: activatedAt,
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
  writeClientState(options.home, nextState);
  return {
    result: {
      tool: toolId,
      status: "updated",
      version: cand.version,
      ...(previous === undefined ? {} : { previousVersion: previous.version }),
      reason: `switched ${toolId} to ${cand.version}`,
    },
    nextState,
  };
}

/** Updates one installed tool: fetch, verify, check, and switch atomically on pass. */
async function updateOneTool(
  tool: InstalledTool,
  record: InstallationRecord,
  state: ClientState,
  options: UpdateClientsOptions,
): Promise<{
  readonly result: ToolUpdateResult;
  readonly nextState: ClientState;
}> {
  const reconciled = reconcileToolState(state.tools[tool.id], tool);
  const nextState = updateStateEntry(
    state,
    tool.id,
    reconciled,
    options.pruneDays,
  );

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
    const check = fetched.code === "authority-unverified" ? "verify" : "fetch";
    return {
      result: {
        tool: tool.id,
        status: "refused",
        check,
        reason: fetched.reason,
      },
      nextState,
    };
  }
  const cand = fetched.value;
  const currentVersion =
    reconciled.active?.version ?? resolveToolClientVersion(tool);
  if (
    cand.programDigest === tool.programDigest &&
    currentVersion === cand.version
  ) {
    return {
      result: {
        tool: tool.id,
        status: "up-to-date",
        version: cand.version,
        reason: `${tool.id} is already on ${cand.version}`,
      },
      nextState,
    };
  }
  if (!options.force && reconciled.refused?.version === cand.version) {
    discardUnkeptCandidate(cand.dir, reconciled.active?.dir, reconciled.kept);
    return {
      result: {
        tool: tool.id,
        status: "skipped-refused",
        version: cand.version,
        check: reconciled.refused.check,
        reason: `version ${cand.version} was previously refused (${reconciled.refused.check}: ${reconciled.refused.reason}); pass --force to retry`,
      },
      nextState,
    };
  }

  const activeDir = reconciled.active?.dir ?? dirname(tool.program);
  const checked = await checkCandidate({
    tool: tool.id,
    version: cand.version,
    program: cand.program,
    pluginRoot: tool.pluginRoot,
    harnessPath: record.harness.path,
    forges: record.forges,
    env: options.env,
    accounts: options.accountsByTool?.[tool.id],
    activeDir,
    timeoutMs: options.timeoutMs,
  });
  if (!checked.ok) {
    return recordFailedCandidate(
      options.home,
      tool.id,
      cand.version,
      cand.dir,
      activeDir,
      reconciled,
      nextState,
      checked.check,
      checked.reason,
    );
  }
  return commitVerifiedCandidate(options, tool.id, cand, reconciled, nextState);
}

/** Prunes one tool's expired kept versions while protecting active, rollback and in-flight versions. */
function pruneToolEntries(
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
    if (existsSync(kept.dir)) {
      try {
        rmSync(kept.dir, { recursive: true, force: true });
      } catch (error) {
        return refuse(
          "dependency-unavailable",
          `cannot prune ${kept.dir} (${errorName(error)})`,
        );
      }
    }
    pruned.push({ tool: toolId, version: kept.version, dir: kept.dir });
  }
  return ok({ pruned, nextEntry: { ...reconciled, kept: remaining } });
}

/** Prunes kept versions older than `pruneDays`, never touching active, rollback, or in-flight attempts. */
function pruneUnderLock(
  home: string,
  place: Place,
  record: InstallationRecord,
  state: ClientState,
  options: PruneOptions,
): Outcome<{
  readonly pruned: readonly PrunedEntry[];
  readonly nextState: ClientState;
}> {
  const days = options.pruneDays ?? state.pruneDays ?? DEFAULT_PRUNE_DAYS;
  const cutoffMs = (options.nowMs ?? now()) - days * MS_PER_DAY;
  const inFlight = activeAttemptPins(place.recordPath);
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
      toolId,
      record.tools.find((t) => t.id === toolId),
      entry,
      inFlight,
      cutoffMs,
    );
    if (!step.ok) return step;
    pruned.push(...step.value.pruned);
    nextState = updateStateEntry(nextState, toolId, step.value.nextEntry);
  }

  const saved = writeClientState(home, nextState);
  if (!saved.ok) return saved;
  return ok({ pruned, nextState });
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
      const tool = installed.value.record.tools.find((t) => t.id === toolId);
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
        installed.value.record,
        state,
        options,
      );
      results.push(step.result);
      state = step.nextState;
    }

    const latestInstalled = readInstalled(options.place);
    const recordForPrune = latestInstalled.ok
      ? latestInstalled.value.record
      : installed.value.record;
    const pruned = pruneUnderLock(
      options.home,
      options.place,
      recordForPrune,
      state,
      { pruneDays: options.pruneDays },
    );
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
  const liveDigest = programDigest(target.program, options.tool);
  if (!liveDigest.ok) return liveDigest;
  if (liveDigest.value !== target.programDigest)
    return refuse(
      "authority-unverified",
      `rollback target ${target.program} failed digest verification`,
    );
  return ok(target);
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
    const switched = switchInstallationTool(options.place, options.tool, {
      program: target.program,
      programDigest: target.programDigest,
      version: target.version,
    });
    if (!switched.ok) return switched;

    const at = now();
    const prevActive = reconciled.active;
    const nextActive: KeptVersion = { ...target, lastActiveAtMs: at };
    const nextToolState: ToolClientState = {
      active: nextActive,
      ...(prevActive === undefined || prevActive.dir === nextActive.dir
        ? {}
        : { previous: { ...prevActive, lastActiveAtMs: at } }),
      kept: keptWith(reconciled.kept, nextActive),
      ...(reconciled.refused === undefined
        ? {}
        : { refused: reconciled.refused }),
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
    const installed = readInstalled(place);
    if (!installed.ok) return installed;
    const stateRead = readClientState(home);
    if (!stateRead.ok) return stateRead;
    const res = pruneUnderLock(
      home,
      place,
      installed.value.record,
      stateRead.value,
      options,
    );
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
