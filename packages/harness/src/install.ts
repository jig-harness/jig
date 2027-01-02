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
  testedProblem,
  toolDrift,
} from "./installed.ts";
import {
  fitProblem,
  installAnew,
  isBeforeReleases,
  programFile,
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
import {
  believedList,
  knownFor,
  learnBeside,
  notNewer,
  nowKnown,
  uncounted,
} from "./trust/believe.ts";
import { readKey } from "./trust/key-file.ts";
import { type Known, writeSeen } from "./trust/seen.ts";
import { type Caller, placeProblem, readTrusted } from "./trusted-file.ts";

export type InstallPlace = ChangePlace;

/** A release whose list was checked, with the key that signed it, and what this machine knows of Jig's keys when it follows a channel. */
interface Verified {
  readonly release: Release;
  readonly key: TrustedKey;
  readonly known: Known | undefined;
}

function releaseFile(path: string, what: string): Outcome<Buffer> {
  const read = readRegularSync(path, what, RELEASE_TEXT_MAX, true);
  return read.ok ? ok(read.bytes) : incompatible(read.problem);
}

function verifiedRelease(
  request: InstallRequest,
  at: InstallPlace,
): Outcome<Verified> {
  const given = readKey(request.key, "the trusted key");
  if (!given.ok) return given;
  const bytes = releaseFile(
    join(resolve(request.release), "manifest.json"),
    "the release manifest",
  );
  if (!bytes.ok) return bytes;
  const known = knownFor(request, given.value, at);
  if (!known.ok) return known;
  const believed = believedList(bytes.value, given.value, known.value);
  if (!believed.ok) return believed;
  const { key, manifest } = believed.value;
  // A successor may have work that this jig does not know. It holds itself to
  // its own list when it checks the set after the switch.
  const problem =
    request.expectedRecord === undefined ? fitProblem(manifest) : undefined;
  if (problem !== undefined) return problem;
  const build = programFile(manifest, at.running.platform);
  if (!build.ok) return build;
  return ok({
    release: {
      folder: resolve(request.release),
      bytes: bytes.value,
      digest: digestOf(bytes.value),
      build: build.value,
      manifest,
    },
    key,
    known: known.value,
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
  isFollowing: boolean,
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
      // copy serves a person's sessions, and work from a hub has jig's. A
      // channel may also have moved on since the release was read.
      (isFollowing || isRecorded(request, tool)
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
  { key, known }: Pick<Verified, "key" | "known">,
  { caller, home }: InstallPlace,
  ends: Pending | undefined,
): Refusal | undefined {
  const installedKey = trustedKey(before.trustedKey);
  const isSuccessor =
    before.trustedKey === key.text ||
    (installedKey.ok && known?.trust.everKnown.has(installedKey.value.id));
  if (isSuccessor !== true) {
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
    : notNewer(sequence, before, known);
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
  firstKnown: Known | undefined,
): Promise<Outcome<Changed>> {
  const provided = provide(release, place);
  if (!provided.ok) return provided;
  // The keys first: a record that counts on them never stands alone.
  if (firstKnown !== undefined) writeSeen(at.home, firstKnown.seen);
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

/** The set to go back to after this install, with its key when another one signed this release. */
function keptBeside(
  last: InstallationRecord | undefined,
  { release, key }: Pick<Verified, "release" | "key">,
): InstallationRecord["kept"] {
  if (last === undefined) return undefined;
  if (last.manifest.digest === release.digest) return last.kept;
  return {
    ...setOf(last),
    ...(last.trustedKey === key.text ? {} : { trustedKey: last.trustedKey }),
  };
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

/** The record of this install, with its files in `folder`. */
function nextRecord(
  { programs, forges, dependencyDirs }: InstallRequest,
  { release, key, known }: Verified,
  tools: readonly InstalledTool[],
  last: InstallationRecord | undefined,
  folder: string,
): Outcome<InstallationRecord> {
  const kept = keptBeside(last, { release, key });
  return parseRecord(
    recordText({
      schema: RECORD_SCHEMA,
      ...setIn(folder, release),
      trustedKey: key.text,
      tools,
      programs,
      forges,
      ...(dependencyDirs === undefined ? {} : { dependencyDirs }),
      ...(kept === undefined ? {} : { kept }),
      ...(known === undefined
        ? {}
        : { keyChanges: known.trust.changes.length }),
    }),
  );
}

async function replaceInstalled(
  request: InstallRequest,
  verified: Verified,
  tools: readonly InstalledTool[],
  at: InstallPlace,
  ends: Pending | undefined,
): Promise<Outcome<Changed>> {
  const { release, key } = verified;
  const beforeText = recordBytes(at.home);
  const sets = setsBefore(request, at, ends);
  if (!sets.ok) return sets;
  const { inForce, last } = sets.value;
  const problem =
    inForce && successionProblem(inForce, release, verified, at, ends);
  if (problem !== undefined) return problem;
  const known = nowKnown(request, { ...verified, bytes: release.bytes }, at);
  if (!known.ok) return known;
  const place = placeFor(release, key.text, inForce, at);
  const isOther = last !== undefined && last.manifest.digest !== release.digest;
  const now = { ...verified, known: known.value };
  const record = nextRecord(request, now, tools, last, place.folder);
  if (!record.ok) return record;
  if (
    (!isOther && ends === undefined) ||
    last === undefined ||
    beforeText === undefined
  )
    return putInPlace(
      request,
      release,
      record.value,
      place,
      at,
      beforeText,
      inForce === undefined ? known.value : undefined,
    );
  return makeChange(at, {
    action: "upgrade",
    before: last,
    isGone:
      known.value !== undefined &&
      uncounted(known.value, last, last.trustedKey) !== undefined,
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
  const verified = verifiedRelease(request, at);
  if (!verified.ok) {
    await learnBeside(request, at);
    return verified;
  }
  const tools = pinnedTools(
    request,
    verified.value.release.manifest,
    verified.value.known !== undefined,
  );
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
