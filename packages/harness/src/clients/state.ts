// Scope: atomic state persistence for managed agent client versions
// (`clients/state.json`), atomic tool-program switching in `installation.json`,
// and per-attempt client version recording (`clients/attempts.jsonl`).
import { randomUUID } from "node:crypto";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, sep } from "node:path";
import { swallow } from "../../../../plugin/shared/errors.ts";
import { attemptsDir, idOfFile, readAttempt } from "../attempts.ts";
import { hexOf } from "../digest.ts";
import {
  installationRevision,
  programDigest,
  readInstalled,
  readRecord,
  type Place,
} from "../installed.ts";
import { standingOf, thisProcess } from "../proc.ts";
import {
  type InstallationRecord,
  type InstalledTool,
  parseRecord,
  recordText,
} from "../record.ts";
import { errorName, ok, type Outcome, refuse } from "../refusal.ts";
import { parseJson } from "../shape.ts";
import { exclusiveInstallLock } from "../shared/gc-lock.ts";
import { readPending } from "../switch/pending.ts";
import { now } from "../time.ts";
import { isolatedTool, type ToolId } from "../tools.ts";
import {
  ATTEMPT_CLIENT_SCHEMA,
  type AttemptClientVersion,
  attemptClientVersionRecord,
  attemptsLogPath,
  CLIENT_PIN_SCHEMA,
  CLIENT_STATE_SCHEMA,
  type ClientPin,
  clientPinRecord,
  type ClientState,
  clientStateRecord,
  clientsDir,
  DEFAULT_PRUNE_DAYS,
  type HelperDigest,
  type KeptVersion,
  METADATA_FILE,
  pinsDir,
  STAGING_PREFIX,
  statePath,
  type ToolClientState,
  toolVersionsDir,
  type VersionMetadata,
  versionMetadataRecord,
} from "./types.ts";

function syncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Atomically writes UTF-8 text to `target` with fsync of file and parent directory. Returns any post-rename `syncDir` error instead of throwing after publication. */
function writeAtomic(target: string, body: string, mode = 0o600): unknown {
  const parent = dirname(target);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const temp = join(parent, `${STAGING_PREFIX}write-${process.pid}`);
  try {
    const fd = openSync(temp, "w", mode);
    try {
      writeFileSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
  try {
    syncDir(parent);
    return undefined;
  } catch (error) {
    return error;
  }
}

function emptyClientState(pruneDays = DEFAULT_PRUNE_DAYS): ClientState {
  return {
    schema: CLIENT_STATE_SCHEMA,
    pruneDays,
    tools: {},
  };
}

/** Reads `<home>/harness/clients/state.json`, or returns a clean default when absent. */
export function readClientState(home: string): Outcome<ClientState> {
  const path = statePath(home);
  if (!existsSync(path)) return ok(emptyClientState());
  try {
    const body = readFileSync(path, "utf8");
    const parsed = parseJson(body, clientStateRecord, "client state");
    return parsed.ok
      ? ok(parsed.value)
      : refuse(
          "version-incompatible",
          `client state at ${path} is invalid at ${parsed.at}`,
        );
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `cannot read client state at ${path} (${errorName(error)})`,
    );
  }
}

/** Validates `state` against the closed `ClientState` schema before persisting or switching. */
export function validateClientState(state: ClientState): Outcome<ClientState> {
  const checked = parseJson(
    JSON.stringify(state),
    clientStateRecord,
    "client state",
  );
  return checked.ok
    ? ok(checked.value)
    : refuse(
        "internal-defect",
        `refusing to write invalid client state at ${checked.at}`,
      );
}

export type WriteClientStateResult =
  | { readonly ok: true; readonly value: undefined }
  | {
      readonly ok: false;
      readonly code: "internal-defect" | "dependency-unavailable";
      readonly reason: string;
      /** True when `renameSync` already published `state.json` and only directory `fsync` failed. */
      readonly published: boolean;
    };

/** Atomically persists `<home>/harness/clients/state.json`, reporting whether publication occurred before any failure. */
export function writeClientStateDetailed(
  home: string,
  state: ClientState,
): WriteClientStateResult {
  const checked = validateClientState(state);
  if (!checked.ok)
    return {
      ok: false,
      code: "internal-defect",
      reason: checked.reason,
      published: false,
    };
  try {
    const syncError = writeAtomic(
      statePath(home),
      `${JSON.stringify(state, null, 2)}\n`,
      0o600,
    );
    if (syncError !== undefined) {
      return {
        ok: false,
        code: "dependency-unavailable",
        reason: `cannot fsync client state directory after publishing state (${errorName(syncError)})`,
        published: true,
      };
    }
    return ok(undefined);
  } catch (error) {
    return {
      ok: false,
      code: "dependency-unavailable",
      reason: `cannot write client state (${errorName(error)})`,
      published: false,
    };
  }
}

/** Atomically persists `<home>/harness/clients/state.json`. */
export function writeClientState(
  home: string,
  state: ClientState,
): Outcome<void> {
  const res = writeClientStateDetailed(home, state);
  return res.ok ? res : refuse(res.code, res.reason);
}

/** Reads `metadata.json` beside `program` (or its parent `bin/..`) when present. */
function readVersionMetadataForProgram(
  program: string,
): VersionMetadata | undefined {
  const candidates = [
    join(dirname(program), METADATA_FILE),
    join(dirname(dirname(program)), METADATA_FILE),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const parsed = parseJson(
        readFileSync(file, "utf8"),
        versionMetadataRecord,
        "client metadata",
      );
      if (parsed.ok && parsed.value.program === program) return parsed.value;
    } catch (error) {
      swallow(error, "unreadable client metadata falls back to unversioned");
    }
  }
  return undefined;
}

/** Resolves the client version for an installed tool from `installation.json` or its versioned folder. */
export function resolveToolClientVersion(
  tool: InstalledTool,
): string | undefined {
  return (
    tool.clientVersion ?? readVersionMetadataForProgram(tool.program)?.version
  );
}

/** Computes SHA-256 digests for every required helper binary beside `program`. */
export function helperDigestsOf(
  program: string,
  toolId: ToolId,
): Outcome<readonly HelperDigest[]> {
  const helpers = isolatedTool(toolId)?.helpers ?? [];
  const binDir = dirname(program);
  const out: HelperDigest[] = [];
  for (const name of [...helpers].sort((a, b) => a.localeCompare(b))) {
    const digest = programDigest(join(binDir, name), toolId);
    if (!digest.ok) return digest;
    out.push({ name, digest: digest.value });
  }
  return ok(out);
}

/** Verifies the live main executable AND every required helper binary against recorded digests. */
export function verifyExecutableLayout(
  toolId: ToolId,
  target: Pick<KeptVersion, "program" | "programDigest" | "helperDigests">,
): Outcome<void> {
  const liveDigest = programDigest(target.program, toolId);
  if (!liveDigest.ok) return liveDigest;
  if (liveDigest.value !== target.programDigest)
    return refuse(
      "authority-unverified",
      `candidate ${toolId} at ${target.program} failed digest verification`,
    );
  const requiredHelpers = isolatedTool(toolId)?.helpers ?? [];
  if (requiredHelpers.length === 0) return ok(undefined);
  if (target.helperDigests === undefined)
    return refuse(
      "authority-unverified",
      `target ${toolId} at ${target.program} lacks recorded helper digests`,
    );
  const liveHelpers = helperDigestsOf(target.program, toolId);
  if (!liveHelpers.ok) return liveHelpers;
  if (liveHelpers.value.length !== target.helperDigests.length)
    return refuse(
      "authority-unverified",
      `helper layout for ${toolId} at ${target.program} changed`,
    );
  for (const expected of target.helperDigests) {
    const actual = liveHelpers.value.find((h) => h.name === expected.name);
    if (actual === undefined || actual.digest !== expected.digest)
      return refuse(
        "authority-unverified",
        `helper ${expected.name} for ${toolId} at ${target.program} failed digest verification`,
      );
  }
  return ok(undefined);
}

/**
 * Atomically switches `toolId` in `installation.json` to `next` under the
 * shared installation lock (`exclusiveInstallLock`), rejecting stale switches
 * if `expectedRevision` no longer matches the live installation record.
 */
export async function switchInstallationTool(
  place: Place,
  toolId: ToolId,
  next: Pick<
    KeptVersion,
    "program" | "programDigest" | "version" | "helperDigests"
  >,
  options?: {
    readonly expectedRevision?: string | undefined;
    readonly installLockRoot?: string | undefined;
  },
): Promise<
  Outcome<{
    readonly previous: InstalledTool;
    readonly updated: InstallationRecord;
  }>
> {
  try {
    return await exclusiveInstallLock(async () => {
      const home = dirname(dirname(place.recordPath));
      const change = readPending(home, place.caller);
      if (!change.ok) return change;
      if (change.value !== undefined)
        return refuse(
          "dependency-unavailable",
          "an upgrade of jig is under way; try again when it has ended",
        );
      const verifiedLayout = verifyExecutableLayout(toolId, next);
      if (!verifiedLayout.ok) return verifiedLayout;
      const current = readRecord(place.recordPath, place.caller);
      if (!current.ok) return current;
      if (
        options?.expectedRevision !== undefined &&
        installationRevision(current.value) !== options.expectedRevision
      )
        return refuse(
          "dependency-unavailable",
          `installation record changed during ${toolId} verification; retry on the new release`,
        );
      const previous = current.value.tools.find((t) => t.id === toolId);
      if (previous === undefined)
        return refuse(
          "invalid-request",
          `${toolId} is not configured in ${place.recordPath}`,
        );
      const updatedTools = current.value.tools.map((entry) =>
        entry.id === toolId
          ? {
              id: entry.id,
              pluginRoot: entry.pluginRoot,
              program: next.program,
              programDigest: next.programDigest,
              clientVersion: next.version,
            }
          : entry,
      );
      const candidateRecord: InstallationRecord = {
        ...current.value,
        tools: updatedTools,
      };
      const verified = parseRecord(recordText(candidateRecord));
      if (!verified.ok) return verified;
      try {
        const syncError = writeAtomic(
          place.recordPath,
          recordText(verified.value),
          0o600,
        );
        if (syncError !== undefined)
          return refuse(
            "dependency-unavailable",
            `cannot fsync installation directory after updating ${place.recordPath} (${errorName(syncError)})`,
          );
        return ok({ previous, updated: verified.value });
      } catch (error) {
        return refuse(
          "dependency-unavailable",
          `cannot update ${place.recordPath} (${errorName(error)})`,
        );
      }
    }, options?.installLockRoot);
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `cannot lock installation record for ${toolId} switch (${errorName(error)})`,
    );
  }
}

/** Whether an update put `program` where it is: only such a client is ever switched away from and pruned. */
export const isManagedClient = ({ id, program }: InstalledTool): boolean =>
  program.includes(join(sep, "harness", "clients", id, "versions", sep));

/**
 * Pins the tools selected for an incoming work order before asynchronous
 * preparation runs so concurrent pruning cannot remove the selected version.
 * Fails closed if the pin cannot be persisted durably.
 */
export function pinSessionClients(
  home: string,
  tools: readonly InstalledTool[],
): Outcome<() => void> {
  const dir = pinsDir(home);
  const pinFile = join(dir, `pin-${process.pid}-${randomUUID()}.json`);
  const record: ClientPin = {
    schema: CLIENT_PIN_SCHEMA,
    harness: thisProcess(),
    tools: tools.map((tool) => {
      const version = resolveToolClientVersion(tool);
      return {
        tool: tool.id,
        programDigest: tool.programDigest,
        ...(version === undefined ? {} : { clientVersion: version }),
      };
    }),
  };
  try {
    writeAtomic(pinFile, `${JSON.stringify(record)}\n`, 0o600);
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `cannot record session client pin in ${dir} (${errorName(error)})`,
    );
  }
  return ok(() => {
    rmSync(pinFile, { force: true });
  });
}

/** Builds a `KeptVersion` entry for an installed tool from `metadata.json` or its pinned digest. */
function inferToolVersion(installedTool: InstalledTool): KeptVersion {
  const meta = readVersionMetadataForProgram(installedTool.program);
  const digestHex = hexOf(installedTool.programDigest);
  const version =
    installedTool.clientVersion ??
    meta?.version ??
    `unmanaged-${digestHex.slice(0, 12)}`;
  const at = now();
  const helpers =
    meta?.helperDigests ??
    (() => {
      const live = helperDigestsOf(installedTool.program, installedTool.id);
      return live.ok && live.value.length > 0 ? live.value : undefined;
    })();
  return {
    version,
    dir: meta?.dir ?? dirname(installedTool.program),
    program: installedTool.program,
    programDigest: installedTool.programDigest,
    installedAtMs: meta?.installedAtMs ?? at,
    lastActiveAtMs: at,
    ...(helpers === undefined ? {} : { helperDigests: helpers }),
    verification: meta?.verification ?? {
      algorithm: "sha256",
      checksum: digestHex,
      source: "installation.json",
      signatureVerified: false,
      signatureKind: "none",
    },
  };
}

/** Reconciles a tool's `state.json` entry with what `installation.json` currently pins. */
export function reconcileToolState(
  existing: ToolClientState | undefined,
  installedTool: InstalledTool,
): ToolClientState {
  const base: ToolClientState = existing ?? { kept: [] };
  if (
    base.active !== undefined &&
    base.active.program === installedTool.program &&
    base.active.programDigest === installedTool.programDigest
  )
    return base;
  const matched = base.kept.find(
    (entry) =>
      entry.program === installedTool.program &&
      entry.programDigest === installedTool.programDigest,
  );
  if (matched !== undefined) {
    const prev =
      base.active !== undefined && base.active.dir !== matched.dir
        ? base.active
        : base.previous;
    return {
      ...base,
      active: { ...matched, lastActiveAtMs: now() },
      ...(prev === undefined ? {} : { previous: prev }),
    };
  }
  const inferred = inferToolVersion(installedTool);
  const prev =
    base.active !== undefined && base.active.dir !== inferred.dir
      ? base.active
      : base.previous;
  const keptBase =
    base.active !== undefined &&
    !base.kept.some((k) => k.dir === base.active?.dir)
      ? [...base.kept, base.active]
      : base.kept;
  return {
    ...base,
    active: inferred,
    ...(prev === undefined ? {} : { previous: prev }),
    kept: [...keptBase.filter((k) => k.dir !== inferred.dir), inferred],
  };
}

/** Appends one attempt's client version record to `<home>/harness/clients/attempts.jsonl`. */
export function appendAttemptClientVersion(
  home: string,
  entry: Omit<AttemptClientVersion, "schema">,
): void {
  const record: AttemptClientVersion = {
    schema: ATTEMPT_CLIENT_SCHEMA,
    ...entry,
  };
  const checked = parseJson(
    JSON.stringify(record),
    attemptClientVersionRecord,
    "attempt client version",
  );
  if (!checked.ok) return;
  try {
    mkdirSync(clientsDir(home), { recursive: true, mode: 0o700 });
    appendFileSync(attemptsLogPath(home), `${JSON.stringify(record)}\n`, {
      mode: 0o600,
    });
  } catch (error) {
    swallow(
      error,
      "attempt client-version audit log write is best-effort and never blocks execution",
    );
  }
}

/** Reads the most recent attempt client version records from `<home>/harness/clients/attempts.jsonl`. */
export function readAttemptClientVersions(
  home: string,
  limit = 100,
): readonly AttemptClientVersion[] {
  const path = attemptsLogPath(home);
  if (!existsSync(path)) return [];
  try {
    const lines = readFileSync(path, "utf8")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "");
    const out: AttemptClientVersion[] = [];
    for (const line of lines.slice(-limit)) {
      const parsed = parseJson(line, attemptClientVersionRecord, "attempt");
      if (parsed.ok) out.push(parsed.value);
    }
    return out;
  } catch (error) {
    swallow(error, "unreadable attempt client-version log returns empty list");
    return [];
  }
}

/** Confirms `candidateDir` is a real, non-symlink direct child of `<home>/harness/clients/<tool>/versions`. */
export function isManagedVersionDir(
  home: string,
  toolId: ToolId,
  candidateDir: string,
): boolean {
  const root = toolVersionsDir(home, toolId);
  if (!existsSync(root) || !existsSync(candidateDir)) return false;
  try {
    if (lstatSync(candidateDir).isSymbolicLink()) return false;
    const realRoot = realpathSync.native(root);
    const realCandidate = realpathSync.native(candidateDir);
    return (
      realCandidate.startsWith(`${realRoot}${sep}`) &&
      dirname(realCandidate) === realRoot
    );
  } catch (error) {
    swallow(
      error,
      "unresolvable candidate path is treated as unmanaged and never pruned",
    );
    return false;
  }
}

/** Reads one pre-launch session pin file, reaping provably dead harnesses and failing closed on unreadable pins. */
function collectOneSessionPin(
  file: string,
  name: string,
  digests: Set<string>,
  versions: Set<string>,
): Outcome<void> {
  let body: string;
  try {
    body = readFileSync(file, "utf8");
  } catch (error) {
    if (errorName(error) === "ENOENT") return ok(undefined);
    return refuse(
      "dependency-unavailable",
      `cannot read session pin ${name} (${errorName(error)}); refusing to prune client versions`,
    );
  }
  const parsed = parseJson(body, clientPinRecord, "client pin");
  if (!parsed.ok)
    return refuse(
      "dependency-unavailable",
      `session pin ${name} is invalid at ${parsed.at}; refusing to prune client versions`,
    );
  const standing = standingOf(parsed.value.harness);
  if (standing === "gone") {
    rmSync(file, { force: true });
    return ok(undefined);
  }
  if (standing !== "running")
    return refuse(
      "dependency-unavailable",
      `session pin ${name} cannot be proven dead; refusing to prune client versions`,
    );
  for (const entry of parsed.value.tools) {
    digests.add(entry.programDigest);
    if (entry.clientVersion !== undefined)
      versions.add(`${entry.tool}:${entry.clientVersion}`);
  }
  return ok(undefined);
}

/** Collects active pre-launch session pins from `<home>/harness/clients/pins/`, reaping provably dead harnesses. */
function collectSessionPins(
  home: string,
  digests: Set<string>,
  versions: Set<string>,
): Outcome<void> {
  const dir = pinsDir(home);
  if (!existsSync(dir)) return ok(undefined);
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `cannot inspect session pins directory ${dir} (${errorName(error)}); refusing to prune client versions`,
    );
  }
  for (const name of names) {
    if (!name.startsWith("pin-") || !name.endsWith(".json")) continue;
    const step = collectOneSessionPin(join(dir, name), name, digests, versions);
    if (!step.ok) return step;
  }
  return ok(undefined);
}

/** Collects program digests and versions referenced by any active attempt or pre-launch session pin on disk; fails closed on unreadable records. */
export function activeAttemptPins(
  home: string,
  recordPath: string,
): Outcome<{
  readonly digests: Set<string>;
  readonly versions: Set<string>;
}> {
  const digests = new Set<string>();
  const versions = new Set<string>();
  const sessionPins = collectSessionPins(home, digests, versions);
  if (!sessionPins.ok) return sessionPins;
  const dir = attemptsDir(recordPath);
  if (!existsSync(dir)) return ok({ digests, versions });
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `cannot inspect active attempts directory ${dir} (${errorName(error)}); refusing to prune client versions`,
    );
  }
  for (const name of names) {
    if (idOfFile(name) === undefined) continue;
    const read = readAttempt(join(dir, name));
    if (!read.ok)
      return refuse(
        read.code,
        `cannot inspect active attempt ${name} (${read.reason}); refusing to prune client versions`,
      );
    if (read.value === undefined) continue;
    if (read.value.programDigest !== undefined)
      digests.add(read.value.programDigest);
    if (
      read.value.clientTool !== undefined &&
      read.value.clientVersion !== undefined
    )
      versions.add(`${read.value.clientTool}:${read.value.clientVersion}`);
  }
  return ok({ digests, versions });
}

/** Whether any tool in `record` points into `realDir`. */
function isReferencedByRecord(
  record: InstallationRecord,
  realDir: string,
): boolean {
  const prefix = `${realDir}${sep}`;
  for (const installedTool of record.tools) {
    const raw = installedTool.program;
    if (raw === realDir || raw.startsWith(prefix)) return true;
    try {
      const resolved = realpathSync.native(raw);
      if (resolved === realDir || resolved.startsWith(prefix)) return true;
    } catch (error) {
      swallow(error, "unresolvable tool path checked against raw path");
    }
  }
  return false;
}

/** Whether two helper-digest lists contain the exact same `(name, digest)` pairs. */
function helperDigestsMatch(
  actual: readonly HelperDigest[] | undefined,
  expected: readonly HelperDigest[] | undefined,
): boolean {
  const a = actual ?? [];
  const b = expected ?? [];
  if (a.length !== b.length) return false;
  const map = new Map<string, string>();
  for (const item of a) {
    if (map.has(item.name)) return false;
    map.set(item.name, item.digest);
  }
  return b.every((item) => map.get(item.name) === item.digest);
}

/** Confirms `existingDir/metadata.json` is valid and matches the candidate's tool, version, paths, digest and helpers. */
export function matchesExistingMetadata(
  existingDir: string,
  tool: ToolId,
  version: string,
  relativeProgram: string,
  expectedDigest: string,
  expectedHelpers?: readonly HelperDigest[],
): boolean {
  const metaPath = join(existingDir, METADATA_FILE);
  if (!existsSync(metaPath) || !lstatSync(metaPath).isFile()) return false;
  let body: string;
  try {
    body = readFileSync(metaPath, "utf8");
  } catch (error) {
    swallow(error, "unreadable existing metadata prevents directory reuse");
    return false;
  }
  const parsed = parseJson(
    body,
    versionMetadataRecord,
    "client version metadata",
  );
  if (!parsed.ok) return false;
  return (
    parsed.value.tool === tool &&
    parsed.value.version === version &&
    parsed.value.dir === existingDir &&
    parsed.value.program === join(existingDir, relativeProgram) &&
    parsed.value.programDigest === expectedDigest &&
    helperDigestsMatch(parsed.value.helperDigests, expectedHelpers)
  );
}

export interface DiscardCandidateTarget {
  readonly version: string;
  readonly program: string;
  readonly programDigest: string;
}

/** Validates that `meta` matches `toolId`, `realDir`, on-disk executable/helper bytes, and optional `expected` candidate fields. */
function metadataMatchesCandidate(
  meta: VersionMetadata,
  toolId: ToolId,
  realDir: string,
  expected?: DiscardCandidateTarget,
): boolean {
  if (meta.tool !== toolId) return false;
  try {
    if (realpathSync.native(meta.dir) !== realDir) return false;
    const realProg = realpathSync.native(meta.program);
    if (!realProg.startsWith(`${realDir}${sep}`)) return false;
  } catch (error) {
    swallow(
      error,
      "unresolvable candidate metadata path fails closed against cleanup",
    );
    return false;
  }
  const actualDigest = programDigest(meta.program, toolId);
  if (!actualDigest.ok || actualDigest.value !== meta.programDigest)
    return false;
  const actualHelpers = helperDigestsOf(meta.program, toolId);
  if (
    !actualHelpers.ok ||
    !helperDigestsMatch(meta.helperDigests, actualHelpers.value)
  )
    return false;
  if (expected !== undefined) {
    if (
      meta.version !== expected.version ||
      meta.program !== expected.program ||
      meta.programDigest !== expected.programDigest
    )
      return false;
  }
  return true;
}

/** Whether `dir`'s metadata is missing/corrupt/stale or referenced by an active attempt/session pin. */
function isCandidatePinned(
  home: string,
  recordPath: string,
  toolId: ToolId,
  dir: string,
  realDir: string,
  expected?: DiscardCandidateTarget,
): boolean {
  const pins = activeAttemptPins(home, recordPath);
  if (!pins.ok) return true;
  if (
    expected !== undefined &&
    (pins.value.digests.has(expected.programDigest) ||
      pins.value.versions.has(`${toolId}:${expected.version}`))
  )
    return true;
  const metaPath = join(dir, METADATA_FILE);
  if (!existsSync(metaPath)) return true;
  let body: string;
  try {
    body = readFileSync(metaPath, "utf8");
  } catch (error) {
    swallow(
      error,
      "unreadable candidate metadata fails closed against cleanup",
    );
    return true;
  }
  const meta = parseJson(
    body,
    versionMetadataRecord,
    "client version metadata",
  );
  if (!meta.ok) return true;
  if (!metadataMatchesCandidate(meta.value, toolId, realDir, expected))
    return true;
  return (
    pins.value.digests.has(meta.value.programDigest) ||
    pins.value.versions.has(`${toolId}:${meta.value.version}`)
  );
}

/** Removes an unreferenced managed candidate dir under `exclusiveInstallLock` after revalidating live installation state. */
export async function discardUnkeptCandidate(
  home: string,
  place: Place,
  toolId: ToolId,
  dir: string,
  activeDir: string | undefined,
  kept: readonly KeptVersion[],
  installLockRoot?: string,
  expected?: DiscardCandidateTarget,
): Promise<void> {
  if (
    dir === activeDir ||
    kept.some((k) => k.dir === dir) ||
    !isManagedVersionDir(home, toolId, dir)
  )
    return;
  try {
    await exclusiveInstallLock(async () => {
      if (!isManagedVersionDir(home, toolId, dir)) return;
      const latest = readInstalled(place);
      if (!latest.ok) return;
      const realDir = realpathSync.native(dir);
      if (isReferencedByRecord(latest.value.record, realDir)) return;
      if (
        isCandidatePinned(
          home,
          place.recordPath,
          toolId,
          dir,
          realDir,
          expected,
        )
      )
        return;
      rmSync(dir, { recursive: true, force: true });
    }, installLockRoot);
  } catch (error) {
    swallow(
      error,
      "contended install lock defers candidate cleanup to future pruning",
    );
  }
}
