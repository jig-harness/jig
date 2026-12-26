import {
  type BigIntStats,
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { Refusal } from "./failure.ts";

/** File identity used to detect changes before re-reading a secret file. */
export interface SecretFileStamp {
  readonly dev: bigint;
  readonly ino: bigint;
  readonly size: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeNs: bigint;
  readonly mode: bigint;
  readonly uid: bigint;
}

export const secretFileStamp = (stat: BigIntStats): SecretFileStamp => ({
  dev: stat.dev,
  ino: stat.ino,
  size: stat.size,
  mtimeNs: stat.mtimeNs,
  ctimeNs: stat.ctimeNs,
  mode: stat.mode,
  uid: stat.uid,
});

export const sameSecretFileStamp = (
  a: SecretFileStamp,
  b: SecretFileStamp,
): boolean =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeNs === b.mtimeNs &&
  a.ctimeNs === b.ctimeNs &&
  a.mode === b.mode &&
  a.uid === b.uid;

/** Mount points whose filesystem is mounted read-only, from the kernel's table. */
export function readOnlyMounts(
  mountinfo: string,
): ReadonlyMap<string, boolean> {
  const mounts = new Map<string, boolean>();
  for (const line of mountinfo.split("\n")) {
    const fields = line.split(" ");
    const point = fields[4]?.replace(/\\([0-7]{3})/g, (_, octal: string) =>
      String.fromCharCode(Number.parseInt(octal, 8)),
    );
    if (point) mounts.set(point, fields[5]?.split(",").includes("ro") ?? false);
  }
  return mounts;
}

/** The nearest enclosing mount decides; an unknown mount is writable. */
export function mountIsReadOnly(
  file: string,
  mounts: ReadonlyMap<string, boolean>,
): boolean {
  let best = "";
  for (const point of mounts.keys())
    if (
      point.length > best.length &&
      (point === "/" || file === point || file.startsWith(`${point}/`))
    )
      best = point;
  return mounts.get(best) ?? false;
}

/** Only the service account may read or write the file, so it must own it.
 * A read-only mount (a mounted secret) may also be root's, and readable by
 * others, because nobody can write through it. */
export function insecureSecretMode(
  mode: number,
  owner: number,
  serviceAccount: number,
  readOnlyMount: boolean,
): boolean {
  if (mode & 0o022) return true;
  if (owner !== serviceAccount && !(readOnlyMount && owner === 0)) return true;
  return Boolean(mode & 0o044) && !readOnlyMount;
}

function mountTable() {
  try {
    return readOnlyMounts(readFileSync("/proc/self/mountinfo", "utf8"));
  } catch {
    return new Map<string, boolean>();
  }
}

/** Reads a secret file and returns its content with the opened file's stat
 * identity. Only reads `/proc/self/mountinfo` when a read-only mount could
 * permit the file's owner or mode. */
export function readSecretFileWithStamp(
  file: string,
  requiredMode?: number,
): { readonly text: string; readonly stamp: SecretFileStamp } {
  const fd = openSync(file, "r");
  try {
    const stat = fstatSync(fd, { bigint: true });
    const mode = Number(stat.mode & 0o777n);
    const uid = Number(stat.uid);
    const account = process.getuid?.() ?? uid;
    if (
      !stat.isFile() ||
      (requiredMode !== undefined && mode !== requiredMode) ||
      insecureSecretMode(mode, uid, account, true) ||
      (insecureSecretMode(mode, uid, account, false) &&
        !mountIsReadOnly(realpathSync(file), mountTable()))
    )
      throw new Refusal("insecure-secret-file", undefined, file);
    return { text: readFileSync(fd, "utf8"), stamp: secretFileStamp(stat) };
  } finally {
    closeSync(fd);
  }
}

/** Reads a secret file after checking its mode on the opened file. A refusal
 * names the file, never its content. */
export function readSecretFile(file: string, requiredMode?: number): string {
  return readSecretFileWithStamp(file, requiredMode).text;
}
