// Scope: installing a release. Everything is verified first, then copied into
// a folder named by the list's digest, and only then does the record change, in
// one rename (switch/change.ts). The first install decides which key is
// trusted; a later one must be signed by it and be newer, or be the same
// release again, which repairs a damaged copy. The way back to an older one is
// `jig rollback`'s alone (rollback.ts).
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { foldersProblem } from "../../../plugin/runtime/standalone-harness-files.ts";
import { readRegularSync } from "./bounded.ts";
import { digestOf, hexOf } from "./digest.ts";
import type { InstallRequest } from "./install-args.ts";
import {
  programDigest,
  programProblem,
  readRecord,
  type Running,
  testedProblem,
  toolDrift,
} from "./installed.ts";
import {
  fitProblem,
  installAnew,
  isBeforeReleases,
  programFile,
  readManifest,
  RELEASE_TEXT_MAX,
  type ReleaseManifest,
  type TrustedKey,
  trustedKey,
} from "./manifest.ts";
import {
  harnessDir,
  type InstallationRecord,
  type InstalledTool,
  parseRecord,
  RECORD_SCHEMA,
  recordPath,
  recordText,
  type RequestedTool,
} from "./record.ts";
import {
  errorName,
  incompatible,
  ok,
  type Outcome,
  type Refusal,
  refuse,
} from "./refusal.ts";
import {
  type Changed,
  type ChangePlace,
  makeChange,
  portsOf,
  recordBytes,
  removeUnfinished,
  replaceRecord,
  settle,
} from "./switch/change.ts";
import { holdInstallLock, makeStartLock } from "./switch/lock.ts";
import { type Pending, readPending } from "./switch/pending.ts";
import {
  publishStaged,
  type Release,
  setIn,
  setOf,
  setProblem,
  stageRelease,
} from "./switch/stage.ts";
import { type Caller, placeProblem, readTrusted } from "./trusted-file.ts";

export type InstallPlace = ChangePlace;

/** A release whose list was checked, with the key that signed it. */
interface Verified {
  readonly release: Release;
  readonly key: TrustedKey;
}

function releaseFile(path: string, what: string): Outcome<Buffer> {
  const read = readRegularSync(path, what, RELEASE_TEXT_MAX, true);
  return read.ok ? ok(read.bytes) : incompatible(read.problem);
}

function verifiedRelease(
  request: InstallRequest,
  running: Running,
): Outcome<Verified> {
  const written =
    "text" in request.key
      ? ok(request.key.text)
      : releaseFile(resolve(request.key.file), "the trusted key");
  if (!written.ok) return written;
  const key = trustedKey(
    typeof written.value === "string"
      ? written.value
      : written.value.toString("utf8"),
  );
  if (!key.ok) return key;
  const bytes = releaseFile(
    join(resolve(request.release), "manifest.json"),
    "the release manifest",
  );
  if (!bytes.ok) return bytes;
  const manifest = readManifest(bytes.value, key.value);
  if (!manifest.ok) return manifest;
  const problem = fitProblem(manifest.value);
  if (problem !== undefined) return problem;
  const build = programFile(manifest.value, running.platform);
  if (!build.ok) return build;
  return ok({
    release: {
      folder: resolve(request.release),
      bytes: bytes.value,
      digest: digestOf(bytes.value),
      build: build.value,
      manifest: manifest.value,
    },
    key: key.value,
  });
}

/** Whether an upgrade took this tool from the record as it was. */
const isRecorded = (
  { expectedRecord }: InstallRequest,
  { id, pluginRoot }: RequestedTool,
): boolean =>
  expectedRecord?.tools.some(
    (tool) => tool.id === id && tool.pluginRoot === pluginRoot,
  ) === true;

/** The tools as the record pins them, or why one of them or a program is not there or not the tested one. */
function pinnedTools(
  request: InstallRequest,
  manifest: ReleaseManifest,
): Outcome<readonly InstalledTool[]> {
  const { git, gh } = request.programs;
  const missing =
    programProblem(git, "git") ??
    (gh === undefined ? undefined : programProblem(gh, "gh"));
  if (missing !== undefined) return missing;
  const tools: InstalledTool[] = [];
  for (const tool of request.tools) {
    const problem =
      programProblem(tool.program, tool.id) ??
      // What the agent tool made of its copy since is its own affair: that
      // copy serves a person's sessions, and work from a hub has jig's.
      (isRecorded(request, tool)
        ? testedProblem(manifest, tool)
        : toolDrift(manifest, tool));
    if (problem !== undefined) return problem;
    const digest = programDigest(tool.program, tool.id);
    if (!digest.ok) return digest;
    tools.push({ ...tool, programDigest: digest.value });
  }
  return ok(tools);
}

/** Why this release may not replace the installed one. */
function successionProblem(
  before: InstallationRecord,
  release: Release,
  key: TrustedKey,
  { caller, home }: InstallPlace,
  ends: Pending | undefined,
): Refusal | undefined {
  if (before.trustedKey !== key.text) {
    const list = readTrusted(before.manifest.path, "-", caller);
    return incompatible(
      list.ok && isBeforeReleases(list.value)
        ? installAnew(recordPath(home))
        : "the release is not signed by the key this machine trusts",
    );
  }
  const { sequence } = release.manifest;
  const isRepair =
    sequence === before.sequence && release.digest === before.manifest.digest;
  // The kept one would have returned by itself, had it been whole.
  const isReturn = release.digest === ends?.kept.manifest;
  return sequence > before.sequence || isRepair || isReturn
    ? undefined
    : incompatible(
        `release ${sequence} is not newer than the installed release ${before.sequence}`,
      );
}

/** Whether `path` names anything, a link that leads nowhere included. */
const isThere = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** The record before this install, or undefined on the first. */
function recordBefore(
  path: string,
  caller: Caller,
): Outcome<InstallationRecord | undefined> {
  if (!isThere(path)) return ok(undefined);
  const before = readRecord(path, caller);
  return before.ok
    ? before
    : incompatible(
        `${before.reason}, so which release and key came before is unknown; to start over, remove ${path}`,
      );
}

/** The folder the release goes to, and whether it is there already, whole. */
function placeFor(
  release: Release,
  key: string,
  before: InstallationRecord | undefined,
  at: InstallPlace,
): { readonly folder: string; readonly isWhole: boolean } {
  const canonical = join(harnessDir(at.home), hexOf(release.digest));
  // A release that was repaired once is in a folder with a longer name.
  const existing =
    [before, before?.kept]
      .map((set) => set?.manifest)
      .filter((manifest) => manifest?.digest === release.digest)
      .map((manifest) => dirname(manifest?.path ?? canonical))[0] ?? canonical;
  if (!isThere(existing)) return { folder: existing, isWhole: false };
  const problem = setProblem(setIn(existing, release), key, {
    caller: at.caller,
    platform: at.running.platform,
  });
  return problem === undefined
    ? { folder: existing, isWhole: true }
    : { folder: `${canonical}-${randomUUID().slice(0, 8)}`, isWhole: false };
}

/** Copies the release into `folder`, unless it is there whole. */
function provide(
  release: Release,
  { folder, isWhole }: ReturnType<typeof placeFor>,
): Outcome<void> {
  if (isWhole) return ok(undefined);
  const staged = stageRelease(dirname(folder), release);
  if (!staged.ok)
    return {
      ...staged,
      reason: `${staged.reason}; the set installed before is still in force`,
    };
  publishStaged(staged.value, folder);
  return ok(undefined);
}

/** Installs over nothing, or repairs the release that is in force: no other set is switched to. */
async function putInPlace(
  request: InstallRequest,
  release: Release,
  record: InstallationRecord,
  place: ReturnType<typeof placeFor>,
  at: InstallPlace,
  before: string | undefined,
): Promise<Outcome<Changed>> {
  const provided = provide(release, place);
  if (!provided.ok) return provided;
  makeStartLock(harnessDir(at.home));
  const written = await replaceRecord(at.home, before, recordText(record));
  if (!written.ok) return written;
  const { refresh, updateTools } = await portsOf(at);
  const jobs = await refresh(record, request.bun);
  return ok({
    record,
    jobs,
    ...(request.updatesTools ? { toolUpdates: updateTools(record) } : {}),
  });
}

/** What comes before this install: the record in force, and the set that passed its check last, which the next one keeps. They differ when a change is ended of which neither set can be in force. */
function setsBefore(
  request: InstallRequest,
  at: InstallPlace,
  ends: Pending | undefined,
): Outcome<{
  readonly inForce: InstallationRecord | undefined;
  readonly last: InstallationRecord | undefined;
}> {
  const before = recordBefore(recordPath(at.home), at.caller);
  if (!before.ok) return before;
  if (
    request.expectedRecord !== undefined &&
    (before.value === undefined ||
      recordText(before.value) !== recordText(request.expectedRecord))
  )
    return refuse(
      "stale-revision",
      "the installation record changed while the upgrade ran; run the upgrade again",
    );
  const last = ends === undefined ? before : parseRecord(ends.kept.record);
  return last.ok ? ok({ inForce: before.value, last: last.value }) : last;
}

async function replaceInstalled(
  request: InstallRequest,
  { release, key }: Verified,
  tools: readonly InstalledTool[],
  at: InstallPlace,
  ends: Pending | undefined,
): Promise<Outcome<Changed>> {
  const beforeText = recordBytes(at.home);
  const sets = setsBefore(request, at, ends);
  if (!sets.ok) return sets;
  const { inForce, last } = sets.value;
  const problem = inForce && successionProblem(inForce, release, key, at, ends);
  if (problem !== undefined) return problem;
  const place = placeFor(release, key.text, inForce, at);
  const isOther = last !== undefined && last.manifest.digest !== release.digest;
  const kept = isOther ? setOf(last) : last?.kept;
  const record = parseRecord(
    recordText({
      schema: RECORD_SCHEMA,
      ...setIn(place.folder, release),
      trustedKey: key.text,
      tools,
      programs: request.programs,
      forges: request.forges,
      ...(request.dependencyDirs === undefined
        ? {}
        : { dependencyDirs: request.dependencyDirs }),
      ...(kept === undefined ? {} : { kept }),
    }),
  );
  if (!record.ok) return record;
  if (
    (!isOther && ends === undefined) ||
    last === undefined ||
    beforeText === undefined
  )
    return putInPlace(request, release, record.value, place, at, beforeText);
  return makeChange(at, {
    action: "upgrade",
    before: last,
    beforeText,
    ends,
    next: record.value,
    bun: request.bun,
    updatesTools: request.updatesTools,
    provide: () => provide(release, place),
    withdraw: () => {
      if (!place.isWhole)
        rmSync(place.folder, { recursive: true, force: true });
    },
  });
}

/** Makes the harness's folder, closed to everybody else, or says why none can be there. A refusal leaves nothing behind. */
function openFolder(dir: string, caller: Caller): Refusal | undefined {
  const no = (problem: string | null | undefined): Refusal | undefined =>
    problem
      ? refuse(
          "invalid-request",
          `the installation directory ${dir} ${problem}`,
        )
      : undefined;
  let lowest = dir;
  while (!existsSync(lowest)) lowest = dirname(lowest);
  // The folders above it are held to what every start of the harness asks.
  const problem =
    no(placeProblem(lowest, caller)) ??
    no(
      foldersProblem(
        lowest === dir ? dirname(realpathSync(dir)) : lowest,
        caller.uid,
      ),
    );
  if (problem !== undefined) return problem;
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const { uid, mode } = statSync(dir);
  if (uid === caller.uid && (mode & 0o077) !== 0) chmodSync(dir, 0o700);
  return no(foldersProblem(dir, caller.uid));
}

/** Runs `change` while no other install does, after what an interrupted one left is finished or taken back. With `mayEnd` it is also run when neither is possible, and is given what was left. */
export async function alone<T>(
  at: InstallPlace,
  change: (ends?: Pending) => Promise<Outcome<T>>,
  mayEnd = false,
): Promise<Outcome<T>> {
  const dir = harnessDir(at.home);
  const lock = await holdInstallLock(dir);
  if (!lock.ok) return lock;
  using _held = lock.value;
  const settled = await settle(at);
  const ends =
    !settled.ok && mayEnd && settled.neitherSet
      ? readPending(at.home, at.caller)
      : ok(undefined);
  if (!settled.ok && ends.ok && ends.value === undefined) return settled;
  if (!ends.ok) return ends;
  removeUnfinished(dir);
  try {
    return await change(ends.value);
  } finally {
    removeUnfinished(dir);
  }
}

/**
 * Installs the release `request` names, or switches to it: the same verified
 * path for the first install and for an upgrade. A first install takes its key
 * from a file; an upgrade passes the key the record trusts, so no other key is
 * ever read.
 */
export async function install(
  request: InstallRequest,
  at: InstallPlace,
): Promise<Outcome<Changed>> {
  const verified = verifiedRelease(request, at.running);
  if (!verified.ok) return verified;
  const tools = pinnedTools(request, verified.value.release.manifest);
  if (!tools.ok) return tools;
  const dir = harnessDir(at.home);
  try {
    const problem = openFolder(dir, at.caller);
    if (problem !== undefined) return problem;
    return await alone(
      at,
      (ends) =>
        replaceInstalled(request, verified.value, tools.value, at, ends),
      true,
    );
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `the release could not be written to ${dir} (${errorName(error)})`,
    );
  }
}
