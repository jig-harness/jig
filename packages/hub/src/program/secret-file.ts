import {
  closeSync,
  fstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { Refusal } from "./failure.ts";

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

/** Reads a secret file after checking its mode on the opened file. A refusal
 * names the file, never its content. */
export function readSecretFile(file: string, requiredMode?: number): string {
  const fd = openSync(file, "r");
  try {
    const stat = fstatSync(fd);
    const account = process.getuid?.() ?? stat.uid;
    if (
      !stat.isFile() ||
      (requiredMode !== undefined && (stat.mode & 0o777) !== requiredMode) ||
      insecureSecretMode(
        stat.mode & 0o777,
        stat.uid,
        account,
        mountIsReadOnly(realpathSync(file), mountTable()),
      )
    )
      throw new Refusal("insecure-secret-file", undefined, file);
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}
