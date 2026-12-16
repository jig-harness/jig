/**
 * The system's own programs and libraries. A program counts when it is in one
 * of the system's directories and root alone can change it, so neither an
 * inherited search path nor a planted file decides what enforces a
 * confinement. What a runtime loads is read from its file and its loader's
 * listing, and only the system's library directories may hold it.
 */
import { existsSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import {
  attempt,
  failed,
  ok,
  type Outcome,
} from "../../plugin/shared/outcome.ts";

const SYSTEM_PROGRAMS = ["/usr/bin", "/bin"];
const SYSTEM_LIBRARIES = /^\/(usr\/)?lib(64)?\//;

const missing = (reason: string) => failed("not-confined", reason);

/** Whether `path` is, as it is written, in a directory of the system's libraries. */
export const inSystemLibraries = (path: string): boolean =>
  SYSTEM_LIBRARIES.test(path) && posix.normalize(path) === path;

/** The system's own copy of the program `name`. */
export function systemProgram(
  name: string,
  directories: readonly string[] = SYSTEM_PROGRAMS,
): Outcome<string, "not-confined"> {
  const path = directories
    .map((directory) => join(directory, name))
    .find((candidate) => existsSync(candidate));
  if (path === undefined)
    return missing(`${name} is not installed in ${directories.join(" or ")}`);
  const stat = attempt("not-confined", `${name} could not be read`, () =>
    statSync(path),
  );
  if (!stat.ok) return stat;
  const { uid, mode } = stat.value;
  return stat.value.isFile() && uid === 0 && (mode & 0o022) === 0
    ? ok(path)
    : missing(`${path} is not a program that root alone can change`);
}

/**
 * The loader a 64-bit little-endian ELF program asks for, from the start of
 * its file; `null` when it names none or is no such program.
 */
export function interpreterOf(start: Uint8Array): string | null {
  const view = new DataView(start.buffer, start.byteOffset, start.byteLength);
  const u64 = (at: number) => Number(view.getBigUint64(at, true));
  try {
    const magic = view.getUint32(0, true) === 0x464c457f;
    if (!magic || view.getUint8(4) !== 2 || view.getUint8(5) !== 1) return null;
    const table = u64(32);
    const size = view.getUint16(54, true);
    for (let at = 0; at < view.getUint16(56, true); at++) {
      const header = table + at * size;
      if (view.getUint32(header, true) !== 3) continue;
      const path = start.subarray(
        u64(header + 8),
        u64(header + 8) + u64(header + 32) - 1,
      );
      return new TextDecoder().decode(path);
    }
    return null;
  } catch (error) {
    // Reading past the end: the file is too short to be a program.
    if (error instanceof RangeError) return null;
    throw error;
  }
}

/**
 * Why `pattern`, the kernel's setting for what becomes of a crashed program's
 * memory, cannot be confined; `null` when it can. A limit stops a file and a
 * started program, but not a service that listens for crashes.
 */
export const corePatternProblem = (pattern: string): string | null =>
  pattern.startsWith("@")
    ? "the host hands the memory of a crashed program to a service (kernel.core_pattern), which no limit on a check prevents"
    : null;

/** The libraries in a loader's listing of a program, each as a path in the system's directories. */
export function librariesIn(
  listing: string,
): Outcome<string[], "not-confined"> {
  const libraries: string[] = [];
  for (const line of listing.split("\n")) {
    const entry = /^\s*(\S+) => (.+?)(?: \(0x[0-9a-f]+\))?$/.exec(line);
    if (entry === null) continue;
    const [, name = "", path = ""] = entry;
    if (!inSystemLibraries(path))
      return missing(
        `the runtime needs the library ${name}, which is not in the system's library directories`,
      );
    libraries.push(path);
  }
  return ok(libraries);
}
