// Scope: installing a release. Everything is verified first, then copied into
// a directory named by the manifest's digest, and only then does the record
// change, in one rename: whatever fails or is interrupted before that leaves
// the set installed before in force. The first install decides which key is
// trusted; a later one must be signed by it and be newer, or be the same
// release again, which repairs a damaged copy.
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { openRegularFile, readRegularSync } from "./bounded.ts";
import { digestOf, digestOfOpen, hexOf } from "./digest.ts";
import type { InstallRequest } from "./install-args.ts";
import {
  programDigest,
  programProblem,
  readRecord,
  type Running,
  toolDrift,
} from "./installed.ts";
import {
  fitProblem,
  installAnew,
  isBeforeReleases,
  programFile,
  readManifest,
  type ReleasedFile,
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
  type Caller,
  placeProblem,
  readTrusted,
  withTrusted,
} from "./trusted-file.ts";

/** How everything unfinished is named. */
const STAGING = ".staging-";

export interface InstallPlace {
  readonly home: string;
  readonly caller: Caller;
  readonly running: Running;
}

/** A release whose signature, build and plugins were all checked. */
interface Verified {
  readonly bytes: Buffer;
  readonly digest: string;
  readonly build: ReleasedFile;
  readonly manifest: ReleaseManifest;
  readonly key: TrustedKey;
}

/** How large a release's manifest or key file may be. */
const RELEASE_FILE_MAX = 4 * 1024 * 1024;
const RELEASE_PROGRAM_MAX = 512 * 1024 * 1024;

function releaseFile(path: string, what: string): Outcome<Buffer> {
  const read = readRegularSync(path, what, RELEASE_FILE_MAX, true);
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
    bytes: bytes.value,
    digest: digestOf(bytes.value),
    build: build.value,
    manifest: manifest.value,
    key: key.value,
  });
}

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
      programProblem(tool.program, tool.id) ?? toolDrift(manifest, tool);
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
  release: Verified,
  { caller, home }: InstallPlace,
): Refusal | undefined {
  if (before.trustedKey !== release.key.text) {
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
  return sequence > before.sequence || isRepair
    ? undefined
    : incompatible(
        `release ${sequence} is not newer than the installed release ${before.sequence}`,
      );
}

/** Whether `path` names anything, a link that leads nowhere included. */
const isThere = (path: string): boolean =>
  lstatSync(path, { throwIfNoEntry: false }) !== undefined;

function syncFile(path: string): void {
  const fd = openSync(path, "r");
  fsyncSync(fd);
  closeSync(fd);
}

/** A complete copy of the release under a name nothing uses yet. */
function stage(
  dir: string,
  request: InstallRequest,
  { build, bytes }: Verified,
): Outcome<string> {
  const source = join(resolve(request.release), build.name);
  const opened = openRegularFile(
    source,
    `the release's ${build.name}`,
    RELEASE_PROGRAM_MAX,
    true,
  );
  if (!opened.ok)
    return incompatible(
      `${opened.problem}; the set installed before is still in force`,
    );
  try {
    const staged = mkdtempSync(join(dir, STAGING));
    const program = join(staged, "jig");
    const out = openSync(program, "wx", 0o755);
    try {
      const buffer = Buffer.allocUnsafe(1 << 20);
      let total = 0;
      for (;;) {
        const size = readSync(opened.fd, buffer, 0, buffer.length, null);
        if (size === 0) break;
        total += size;
        if (total > opened.stat.size) break;
        let written = 0;
        while (written < size) {
          written += writeSync(out, buffer, written, size - written);
        }
      }
      if (total !== opened.stat.size) {
        rmSync(staged, { recursive: true, force: true });
        return incompatible(`the release's ${build.name} changed while read`);
      }
      fsyncSync(out);
    } finally {
      closeSync(out);
    }
    chmodSync(program, 0o555);
    writeFileSync(join(staged, "manifest.json"), bytes);
    chmodSync(join(staged, "manifest.json"), 0o444);
    const fd = openSync(program, "r");
    const digest = digestOfOpen(fd);
    fsyncSync(fd);
    closeSync(fd);
    syncFile(join(staged, "manifest.json"));
    if (digest === build.digest) {
      syncFile(staged);
      return ok(staged);
    }
    rmSync(staged, { recursive: true, force: true });
    return incompatible(
      `the release's ${build.name} is not the build it signs`,
    );
  } finally {
    closeSync(opened.fd);
  }
}

/** Whether `target` already holds this release, unchanged. */
function holdsRelease(
  target: string,
  release: Verified,
  caller: Caller,
): boolean {
  const manifest = readTrusted(join(target, "manifest.json"), "-", caller);
  const program = withTrusted(join(target, "jig"), "-", caller, (fd) =>
    digestOfOpen(fd),
  );
  return (
    manifest.ok &&
    manifest.value.equals(release.bytes) &&
    program.ok &&
    program.value === release.build.digest
  );
}

/** Publishes a durable copy without moving the directory any reader already uses. */
function publishCopy(staged: string, target: string): void {
  renameSync(staged, target);
  syncFile(dirname(target));
}

/** Writes the record in one rename; `replaced` is called as soon as the new one is in force. */
function writeRecord(
  path: string,
  record: InstallationRecord,
  replaced: () => void,
): void {
  const next = join(dirname(path), `${STAGING}record-${process.pid}`);
  const fd = openSync(next, "w", 0o600);
  writeFileSync(fd, recordText(record));
  fsyncSync(fd);
  closeSync(fd);
  renameSync(next, path);
  replaced();
  syncFile(dirname(path));
}

/** Removes every entry of `dir` that `isDone` with. */
function clear(dir: string, isDone: (name: string) => boolean): void {
  for (const name of readdirSync(dir).filter(isDone))
    rmSync(join(dir, name), { recursive: true, force: true });
}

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

function replaceInstalled(
  request: InstallRequest,
  release: Verified,
  tools: readonly InstalledTool[],
  at: InstallPlace,
  replaced: () => void,
): Outcome<InstallationRecord> {
  const dir = harnessDir(at.home);
  const path = recordPath(at.home);
  const before = recordBefore(path, at.caller);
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
  const problem =
    before.value === undefined
      ? undefined
      : successionProblem(before.value, release, at);
  if (problem !== undefined) return problem;
  const staged = stage(dir, request, release);
  if (!staged.ok) return staged;
  const canonical = join(dir, hexOf(release.digest));
  const installed = before.value?.manifest;
  const existing =
    installed?.digest === release.digest ? dirname(installed.path) : canonical;
  const reusable = holdsRelease(existing, release, at.caller);
  const target =
    reusable || !isThere(existing)
      ? existing
      : `${canonical}-${basename(staged.value).slice(STAGING.length)}`;
  const record = parseRecord(
    recordText({
      schema: RECORD_SCHEMA,
      sequence: release.manifest.sequence,
      harness: {
        path: join(target, "jig"),
        digest: release.build.digest,
        version: release.manifest.parts.jig.version,
      },
      manifest: { path: join(target, "manifest.json"), digest: release.digest },
      trustedKey: release.key.text,
      tools,
      programs: request.programs,
      forges: request.forges,
      ...(request.dependencyDirs === undefined
        ? {}
        : { dependencyDirs: request.dependencyDirs }),
    }),
  );
  if (!record.ok) return record;
  if (!reusable) publishCopy(staged.value, target);
  writeRecord(path, record.value, replaced);
  // The version before stays, for a harness that still runs from it; the same
  // release again replaces nothing, so it removes nothing either.
  const previous = before.value?.manifest.path;
  if (previous !== undefined && installed?.digest !== release.digest)
    clear(
      dir,
      (name) =>
        /^[0-9a-f]{64}(?:-[a-zA-Z0-9]+)?$/.test(name) &&
        ![target, dirname(previous)].includes(join(dir, name)),
    );
  return record;
}

/** Runs `change` while no other install does, and removes what it or an interrupted one left unfinished. */
function alone<T>(dir: string, change: () => Outcome<T>): Outcome<T> {
  const lock = join(dir, "install.lock");
  try {
    closeSync(openSync(lock, "wx", 0o600));
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      `another install is running, or one was interrupted (${errorName(error)}); if none is running, remove ${lock}`,
    );
  }
  try {
    return cleanedAfter(dir, change);
  } finally {
    // The outcome of the install is what counts; a lock left behind is told.
    try {
      rmSync(lock, { force: true });
    } catch (error) {
      process.stderr.write(
        `jig: the install lock ${lock} stays (${errorName(error)}); remove it before the next install\n`,
      );
    }
  }
}

/** Runs `change` and removes what is unfinished; when both fail, the failure of `change` is the one that counts. */
function cleanedAfter<T>(dir: string, change: () => Outcome<T>): Outcome<T> {
  const clean = () => clear(dir, (name) => name.startsWith(STAGING));
  let outcome: Outcome<T>;
  try {
    outcome = change();
  } catch (error) {
    try {
      clean();
    } catch (second) {
      process.stderr.write(
        `jig: unfinished files stay in ${dir} (${errorName(second)})\n`,
      );
    }
    throw error;
  }
  if (outcome.ok) {
    clean();
  } else {
    try {
      clean();
    } catch (error) {
      process.stderr.write(
        `jig: unfinished files stay in ${dir} (${errorName(error)})\n`,
      );
    }
  }
  return outcome;
}

/** Closes a directory of this user's to everybody else. */
function closeToOthers(dir: string, caller: Caller): void {
  const { uid, mode } = statSync(dir);
  if (uid === caller.uid && (mode & 0o077) !== 0) chmodSync(dir, 0o700);
}

/**
 * Installs the release `request` names, or replaces the installed set with
 * it: the same verified, atomic path for the first install and for an
 * upgrade. A first install takes its key from a file; an upgrade passes the
 * key the record trusts, so no other key is ever read.
 */
export function install(
  request: InstallRequest,
  at: InstallPlace,
): Outcome<InstallationRecord> {
  const release = verifiedRelease(request, at.running);
  if (!release.ok) return release;
  const tools = pinnedTools(request, release.value.manifest);
  if (!tools.ok) return tools;
  const dir = harnessDir(at.home);
  let isReplaced = false;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const place = placeProblem(dir, at.caller);
    if (place !== undefined)
      return refuse(
        "invalid-request",
        `the installation directory ${dir} ${place}`,
      );
    closeToOthers(dir, at.caller);
    return alone(dir, () =>
      replaceInstalled(request, release.value, tools.value, at, () => {
        isReplaced = true;
      }),
    );
  } catch (error) {
    return refuse(
      "dependency-unavailable",
      isReplaced
        ? `the release is in force, but installing it in ${dir} was not finished (${errorName(error)})`
        : `the release could not be written to ${dir} (${errorName(error)}); the set installed before is still in force`,
    );
  }
}
