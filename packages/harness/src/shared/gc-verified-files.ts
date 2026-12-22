/** Repository declarations name the files. Machine bounds authorize executables. */
import { isAbsolute, resolve } from "node:path";
import { isMapping } from "../../../../plugin/shared/config-layers.ts";
import { failed, ok, type Outcome } from "../../../../plugin/shared/outcome.ts";
import { regenerablePaths } from "./gc-regenerable-paths.ts";

type Definitions = Readonly<Record<string, string>>;
/** A null verifier protects its file while the machine's approval is missing. */
export type VerifiedFiles = ReadonlyMap<string, string | null>;

export function parseVerifiedFiles(
  value: unknown,
): Outcome<Definitions | undefined, "configuration"> {
  if (value === undefined) return ok(undefined);
  const keys = isMapping(value) ? Object.keys(value) : [];
  const paths = regenerablePaths(keys);
  if (!isMapping(value) || !paths.ok || keys.some((key) => key.endsWith("/")))
    return failed(
      "configuration",
      "gc.verified_files must map exact literal relative file paths to absolute verifiers",
    );
  const folded: string[] = [];
  for (const [path, verifier] of Object.entries(value)) {
    const key = path.toLowerCase();
    if (folded.some((other) => relatedPath(key, other)))
      return failed(
        "configuration",
        "gc.verified_files paths must not overlap",
      );
    folded.push(key);
    if (
      typeof verifier !== "string" ||
      !isAbsolute(verifier) ||
      resolve(verifier) !== verifier ||
      [...verifier].some((character) => character.charCodeAt(0) < 32)
    )
      return failed(
        "configuration",
        "gc.verified_files verifiers must be normalized absolute executable paths",
      );
  }
  return ok(value as Definitions);
}

/** Equal paths and ancestors must use the same path-component boundary. */
export function relatedPath(left: string, right: string): boolean {
  return (
    left === right ||
    left.startsWith(`${right}/`) ||
    right.startsWith(`${left}/`)
  );
}

export function confirmedVerifiedFiles(
  current: Definitions = {},
  installed: Definitions = {},
): VerifiedFiles {
  return new Map(
    [...new Set([...Object.keys(current), ...Object.keys(installed)])].map(
      (path) => [
        path,
        Object.hasOwn(current, path) && current[path] === installed[path]
          ? (current[path] ?? null)
          : null,
      ],
    ),
  );
}
