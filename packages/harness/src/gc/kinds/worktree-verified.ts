/** A verifier receives only a private copy of the ignored file's bytes. */
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readSync,
  realpathSync,
  rmSync,
  writeSync,
  type BigIntStats,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { run } from "../../../../../plugin/shared/proc.ts";
import { currentMs } from "../../../../../plugin/shared/time.ts";
import {
  relatedPath,
  type VerifiedFiles,
} from "../../../../../plugin/shared/gc-verified-files.ts";

const VERIFY_LIMIT_MS = 30_000;
const MAX_SNAPSHOT_BYTES = 256n * 1024n * 1024n;

type CheckOutcome =
  | "verified"
  | "unavailable"
  | "rejected"
  | "verifier-error"
  | "timed-out"
  | "not-a-regular-file"
  | "too-large"
  | "unreadable"
  | "unverified"
  | "changed";

export interface VerificationResult {
  path: string;
  outcome: CheckOutcome;
}
interface Observation {
  identity: string;
  regular: boolean;
  size?: bigint;
}
interface Witness {
  observed: Observation;
  digest?: string;
}
export interface VerifiedFileEvidence {
  results: VerificationResult[];
  files: Map<string, boolean>;
  witnesses: Map<string, Witness>;
}
/**
 * Where a verifier may live. `trusted` holds the machine's installation
 * roots: an executable must resolve beneath one, so a checkout cannot supply
 * its own. `excluded` holds the roots worktrees appear in, so a trusted root
 * that happens to contain one cannot authorize an executable inside it.
 */
export interface VerifierRoots {
  readonly trusted: readonly string[];
  readonly excluded: readonly string[];
}
const NO_ROOTS: VerifierRoots = { trusted: [], excluded: [] };

function objectId(stat: BigIntStats): string {
  return `${stat.dev}:${stat.ino}`;
}

function version(stat: BigIntStats): string {
  return [
    objectId(stat),
    stat.mode,
    stat.size,
    stat.mtimeNs,
    stat.ctimeNs,
  ].join(":");
}

/** Follow directory components only. An absent path can be checked again. */
function observe(root: string, path: string): Observation {
  let at = root;
  const parents: string[] = [];
  const parts = path.split("/");
  for (const component of ["", ...parts.slice(0, -1)]) {
    at = join(at, component);
    const stat = lstatSync(at, { bigint: true, throwIfNoEntry: false });
    if (stat === undefined) return { regular: false, identity: "absent" };
    if (!stat.isDirectory())
      return {
        regular: false,
        identity: [...parents, version(stat)].join("/"),
      };
    parents.push(objectId(stat));
  }
  const stat = lstatSync(join(root, path), {
    bigint: true,
    throwIfNoEntry: false,
  });
  if (stat === undefined) return { regular: false, identity: "absent" };
  return {
    regular: stat.isFile(),
    size: stat.size,
    identity: [...parents, version(stat)].join("/"),
  };
}

function writeChunk(fd: number, chunk: Buffer): boolean {
  let written = 0;
  while (written < chunk.length) {
    const count = writeSync(fd, chunk, written, chunk.length - written);
    if (count === 0) return false;
    written += count;
  }
  return true;
}

/** Copy an open file's bytes into another descriptor within the deadline. */
function copyContents(
  source: number,
  target: number,
  deadline: number,
): boolean {
  const buffer = Buffer.alloc(64 * 1024);
  while (currentMs() < deadline) {
    const length = readSync(source, buffer, 0, buffer.length, null);
    if (length === 0) return true;
    if (!writeChunk(target, buffer.subarray(0, length))) return false;
  }
  return false;
}

function hashOpenFile(
  fd: number,
  deadline: number,
  copy: number | undefined,
): string | null {
  const hash = createHash("sha256");
  const buffer = Buffer.alloc(64 * 1024);
  let remaining = MAX_SNAPSHOT_BYTES;
  while (currentMs() < deadline) {
    const length = readSync(fd, buffer, 0, buffer.length, null);
    if (length === 0) return hash.digest("hex");
    remaining -= BigInt(length);
    if (remaining < 0n) return null;
    const chunk = buffer.subarray(0, length);
    hash.update(chunk);
    if (copy !== undefined && !writeChunk(copy, chunk)) return null;
  }
  return null;
}

/** Hash the open file and check that all reads saw the same named object. */
function digest(
  root: string,
  path: string,
  observed: Observation,
  deadline: number,
  copy?: number,
): string | null {
  const name = join(root, path);
  const fd = openSync(
    name,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const start = fstatSync(fd, { bigint: true });
    if (!start.isFile() || !observed.identity.endsWith(`/${version(start)}`))
      return null;
    const hash = hashOpenFile(fd, deadline, copy);
    if (hash === null) return null;
    if (
      version(fstatSync(fd, { bigint: true })) !== version(start) ||
      observe(root, path).identity !== observed.identity
    )
      return null;
    return hash;
  } finally {
    closeSync(fd);
  }
}

function inside(root: string, path: string): boolean {
  const delta = relative(root, path);
  return delta !== ".." && !delta.startsWith(`..${sep}`) && !isAbsolute(delta);
}

function canonicalRoot(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}

/**
 * Whether `path` sits inside a Git checkout that carries Git's checkout
 * marker in an ancestor: a `.git` directory or the `.git` file a linked
 * worktree or submodule has. A checkout of any repository changes
 * independently of the machine's policy, so a marked one is refused
 * whichever repository owns it, without an inventory of this repository's
 * roots.
 *
 * The scan cannot recognize a working tree that reaches an external Git
 * directory through `core.worktree` or `GIT_DIR`/`GIT_WORK_TREE`: such a
 * tree carries no marker, and nothing in it says which directory belongs
 * to it. Trust therefore rests on the installation root being writable
 * only by the machine, which no checkout can put content into; this scan
 * is the additional refusal for the layouts a marker reveals. An
 * unreadable ancestor is left to the caller's error path, which refuses
 * verification.
 */
function insideCheckout(path: string): boolean {
  let directory = dirname(path);
  for (;;) {
    if (
      lstatSync(join(directory, ".git"), { throwIfNoEntry: false }) !==
      undefined
    )
      return true;
    const parent = dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}

/**
 * Whether POSIX mode bits alone establish protection on `platform`. Only Linux
 * is trusted here: on macOS, access-control lists can grant another account
 * write or directory-modification permissions independently of mode bits, and
 * Windows uses a different access-control model that Node does not expose here.
 * On other platforms a verifier is treated as unavailable rather than trusted
 * unchecked.
 */
function modeBitsTrusted(platform: NodeJS.Platform): boolean {
  return platform === "linux";
}

/**
 * Whether an object is a verifier the machine's own: owned by the collector's
 * account or root, writable by neither group nor others, and carrying no
 * other hard link. A checkout can hard-link a file it may write and change the
 * executable through the alias, so the root's protection has to reach the
 * file's contents and aliases. Mode-bit protection is trusted on Linux only;
 * on other platforms the verifier is refused rather than trusted unchecked.
 */
function verifierFileProtected(
  stat: BigIntStats,
  platform: NodeJS.Platform,
): boolean {
  if (!modeBitsTrusted(platform)) return false;
  const uid = process.getuid?.();
  return (
    stat.nlink === 1n &&
    (stat.mode & 0o022n) === 0n &&
    (stat.uid === 0n || (uid !== undefined && stat.uid === BigInt(uid)))
  );
}

/** Whether a directory is the machine's own and writable by no group or other. */
function verifierDirectoryProtected(
  stat: BigIntStats,
  platform: NodeJS.Platform,
): boolean {
  if (!modeBitsTrusted(platform)) return false;
  const uid = process.getuid?.();
  return (
    stat.isDirectory() &&
    (stat.mode & 0o022n) === 0n &&
    (stat.uid === 0n || (uid !== undefined && stat.uid === BigInt(uid)))
  );
}

/**
 * The directories a trusted root's protection has to reach: the root itself,
 * then every directory between it and the verifier's parent. Enumerated in one
 * place so the root cannot be skipped when the verifier sits below a
 * subdirectory.
 */
function protectedChain(root: string, executable: string): string[] {
  const chain = [root];
  let at = root;
  for (const part of relative(root, dirname(executable)).split(sep)) {
    if (part === "") continue;
    at = join(at, part);
    chain.push(at);
  }
  return chain;
}

/**
 * Whether a directory above the trusted root lets no other account rename an
 * entry in it: the machine's own, and either writable by no group or other or
 * sticky, like `/tmp`. A sticky directory lets only an entry's owner, the
 * directory's owner or root rename the entry, and the entry below it on the
 * path is checked to be the machine's own too.
 */
function verifierAncestorProtected(
  stat: BigIntStats,
  platform: NodeJS.Platform,
): boolean {
  if (!modeBitsTrusted(platform)) return false;
  const uid = process.getuid?.();
  return (
    stat.isDirectory() &&
    ((stat.mode & 0o022n) === 0n || (stat.mode & 0o1000n) !== 0n) &&
    (stat.uid === 0n || (uid !== undefined && stat.uid === BigInt(uid)))
  );
}

/** Every directory above the canonical trusted root, up to the filesystem root. */
function rootAncestors(root: string): string[] {
  const ancestors: string[] = [];
  for (let at = dirname(root); ; at = dirname(at)) {
    ancestors.push(at);
    if (dirname(at) === at) return ancestors;
  }
}

function directoryIs(
  directory: string,
  check: (stat: BigIntStats) => boolean,
): boolean {
  const stat = lstatSync(directory, { bigint: true, throwIfNoEntry: false });
  return stat !== undefined && check(stat);
}

/**
 * Whether every directory on the verifier's canonical path, from the
 * filesystem root down to its parent, is beyond another account's reach. The
 * protected chain — the trusted root and everything below it — must be the
 * machine's own and writable by no group or other. Each directory above the
 * root must keep another account from renaming the entry that leads to the
 * root. A gap anywhere on the path lets another account swap in a different
 * directory, or a symbolic link to one, after these checks but before the
 * verifier is opened; checking the whole path leaves no such gap.
 */
function chainProtected(
  root: string,
  executable: string,
  platform: NodeJS.Platform,
): boolean {
  if (!modeBitsTrusted(platform)) return false;
  return (
    protectedChain(root, executable).every((directory) =>
      directoryIs(directory, (stat) =>
        verifierDirectoryProtected(stat, platform),
      ),
    ) &&
    rootAncestors(root).every((directory) =>
      directoryIs(directory, (stat) =>
        verifierAncestorProtected(stat, platform),
      ),
    )
  );
}

/**
 * Whether `executable` is a path the machine may authorize: canonical, beneath
 * a trusted installation root, with every directory on its path protected,
 * inside no checkout that carries Git's marker, and beneath no excluded root.
 * Trust comes from the installation root being writable only by the machine: a
 * checkout changes independently of the machine's policy, whatever repository
 * it belongs to, so it never widens this, and the marker scan below refuses
 * the layouts it can see.
 */
function authorizedExecutable(
  root: string,
  executable: string,
  roots: VerifierRoots,
  platform: NodeJS.Platform,
): boolean {
  if (!modeBitsTrusted(platform)) return false;
  const trusted = roots.trusted.map(canonicalRoot);
  const excluded = [root, ...roots.excluded].map(canonicalRoot);
  return (
    realpathSync.native(executable) === executable &&
    trusted.some(
      (candidate) =>
        inside(candidate, executable) &&
        chainProtected(candidate, executable, platform),
    ) &&
    !insideCheckout(executable) &&
    !excluded.some((candidate) => inside(candidate, executable))
  );
}

/**
 * Copy the authorized verifier into `scratch`, a directory only this account
 * can write, and return the copy's path. The file's protection is checked on
 * the opened object, not on a pathname looked up later, and the copy is kept
 * only when the object's version is unchanged by it. The copy is what runs, so
 * a checkout that replaces the file or its directory after the checks, or
 * writes through a hard link made after them, cannot change what executes.
 */
function pinnedVerifier(
  root: string,
  executable: string,
  roots: VerifierRoots,
  scratch: string,
  deadline: number,
  platform: NodeJS.Platform,
): string | null {
  if (!modeBitsTrusted(platform)) return null;
  if (!authorizedExecutable(root, executable, roots, platform)) return null;
  const source = openSync(
    executable,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    const start = fstatSync(source, { bigint: true });
    if (!start.isFile() || !verifierFileProtected(start, platform)) return null;
    const pinned = join(scratch, "verifier");
    const target = openSync(pinned, "wx", 0o700);
    try {
      if (!copyContents(source, target, deadline)) return null;
    } finally {
      closeSync(target);
    }
    if (version(start) !== version(fstatSync(source, { bigint: true })))
      return null;
    chmodSync(pinned, 0o700);
    return pinned;
  } finally {
    closeSync(source);
  }
}

function verifierEnvironment(directory: string): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin",
    TMPDIR: directory,
    TMP: directory,
    TEMP: directory,
  };
}

interface Check {
  outcome: CheckOutcome;
  digest?: string;
}

function copyForVerifier(
  root: string,
  path: string,
  observed: Observation,
  deadline: number,
  copy: string,
): string | null {
  const fd = openSync(copy, "wx", 0o600);
  try {
    return digest(root, path, observed, deadline, fd);
  } finally {
    closeSync(fd);
  }
}

async function runVerifier(
  executable: string,
  copy: string,
  scratch: string,
  deadline: number,
): Promise<CheckOutcome> {
  const remaining = deadline - currentMs();
  if (remaining <= 0) return "timed-out";
  const result = await run([executable, copy], {
    cwd: scratch,
    env: verifierEnvironment(scratch),
    timeoutSec: remaining / 1000,
    reapGroup: true,
    stdin: "",
    stdout: "ignore",
  });
  if (result.timedOut || currentMs() >= deadline) return "timed-out";
  if (
    result.spawnFailed ||
    result.bufferExceeded ||
    result.groupSurvived ||
    result.signal !== undefined
  )
    return "verifier-error";
  if (result.code === 0) return "verified";
  return result.code === 1 ? "rejected" : "verifier-error";
}

/** Give the verifier a copy, then confirm that both objects still match it. */
async function verifySnapshot(
  root: string,
  path: string,
  executable: string,
  observed: Observation,
  deadline: number,
  scratch: string,
): Promise<Check> {
  const copy = join(scratch, "candidate");
  const hash = copyForVerifier(root, path, observed, deadline, copy);
  if (currentMs() >= deadline) return { outcome: "timed-out" };
  if (hash === null) return { outcome: "changed" };
  chmodSync(copy, 0o400);
  const copyState = observe(scratch, "candidate");
  const outcome = await runVerifier(executable, copy, scratch, deadline);
  if (outcome !== "verified") return { outcome };
  if (digest(scratch, "candidate", copyState, deadline) !== hash)
    return {
      outcome: currentMs() >= deadline ? "timed-out" : "verifier-error",
    };
  if (digest(root, path, observed, deadline) !== hash)
    return { outcome: currentMs() >= deadline ? "timed-out" : "changed" };
  return { outcome: "verified", digest: hash };
}

async function verify(
  root: string,
  path: string,
  executable: string | null,
  observed: Observation,
  deadline: number,
  roots: VerifierRoots,
  platform: NodeJS.Platform,
): Promise<Check> {
  if (!observed.regular) return { outcome: "not-a-regular-file" };
  if (executable === null) return { outcome: "unavailable" };
  if ((observed.size ?? 0n) > MAX_SNAPSHOT_BYTES)
    return { outcome: "too-large" };
  if (!modeBitsTrusted(platform)) return { outcome: "unavailable" };
  let scratch: string | undefined;
  try {
    const temporaryRoot = realpathSync.native(tmpdir());
    if (inside(root, temporaryRoot)) return { outcome: "unavailable" };
    scratch = mkdtempSync(join(temporaryRoot, "jig-gc-verify-"));
    const pinned = pinnedVerifier(
      root,
      executable,
      roots,
      scratch,
      deadline,
      platform,
    );
    if (pinned === null) return { outcome: "unavailable" };
    return await verifySnapshot(
      root,
      path,
      pinned,
      observed,
      deadline,
      scratch,
    );
  } catch {
    return { outcome: "unreadable" };
  } finally {
    if (scratch !== undefined)
      rmSync(scratch, { recursive: true, force: true });
  }
}

export async function inspectVerifiedFiles(
  root: string,
  entries: readonly string[],
  rules: VerifiedFiles,
  roots: VerifierRoots = NO_ROOTS,
  platform: NodeJS.Platform = process.platform,
): Promise<VerifiedFileEvidence> {
  const deadline = currentMs() + VERIFY_LIMIT_MS;
  const results: VerificationResult[] = [];
  const files = new Map<string, boolean>();
  const witnesses = new Map<string, Witness>();
  const canonical = realpathSync.native(root);
  for (const [path, executable] of rules) {
    try {
      const observed = observe(root, path);
      const listed = entries.some((entry) =>
        relatedPath(entry.replace(/\/$/, "").toLowerCase(), path.toLowerCase()),
      );
      const result =
        listed && observed.identity !== "absent"
          ? await verify(
              canonical,
              path,
              executable,
              observed,
              deadline,
              roots,
              platform,
            )
          : undefined;
      if (result) results.push({ path, outcome: result.outcome });
      if (result) files.set(path, result.outcome === "verified");
      witnesses.set(
        path,
        result?.digest === undefined
          ? { observed }
          : { observed, digest: result.digest },
      );
    } catch {
      files.set(path, false);
      results.push({ path, outcome: "unreadable" });
    }
  }
  return { results, files, witnesses };
}

/**
 * Reconcile evidence taken from an earlier listing with the one just taken:
 * a rule whose file this listing names but the evidence never judged has no
 * verdict, and reusing the earlier evidence would let a broader rule account
 * for it. It is recorded unverified, which keeps the file, and returned so a
 * caller can name it.
 */
export function reconcileVerifiedFiles(
  entries: readonly string[],
  rules: VerifiedFiles,
  evidence: VerifiedFileEvidence,
): VerificationResult | undefined {
  let unjudged: VerificationResult | undefined;
  for (const path of rules.keys()) {
    if (evidence.results.some((result) => result.path === path)) continue;
    const listed = entries.some((entry) =>
      relatedPath(entry.replace(/\/$/, "").toLowerCase(), path.toLowerCase()),
    );
    if (!listed) continue;
    const result: VerificationResult = { path, outcome: "unverified" };
    evidence.results.push(result);
    evidence.files.set(path, false);
    unjudged ??= result;
  }
  return unjudged;
}

type VerificationCheck = "contents" | "versions";

function firstChangedFile(
  root: string,
  evidence: VerifiedFileEvidence | undefined,
  check: VerificationCheck,
): VerificationResult | undefined {
  const deadline = currentMs() + VERIFY_LIMIT_MS;
  for (const [path, witness] of evidence?.witnesses ?? []) {
    try {
      const observed = observe(root, path);
      if (
        observed.identity === witness.observed.identity &&
        (check === "versions" ||
          witness.digest === undefined ||
          digest(root, path, observed, deadline) === witness.digest)
      )
        continue;
    } catch {
      // A file that can no longer be inspected cannot support collection.
    }
    return { path, outcome: "changed" };
  }
  return undefined;
}

/** End a digest scan with a quick pass over every object, including earlier files. */
export function changedVerifiedFile(
  root: string,
  evidence: VerifiedFileEvidence | undefined,
  check: VerificationCheck,
): VerificationResult | undefined {
  if (check === "contents") {
    const changed = firstChangedFile(root, evidence, check);
    if (changed !== undefined) return changed;
  }
  return firstChangedFile(root, evidence, "versions");
}

/** Replace the affected outcome while keeping the other files' results. */
export function verificationResults(
  evidence: VerifiedFileEvidence | undefined,
  changed?: VerificationResult,
): VerificationResult[] {
  const results = evidence?.results ?? [];
  if (changed === undefined) return results;
  return [...results.filter((file) => file.path !== changed.path), changed];
}
