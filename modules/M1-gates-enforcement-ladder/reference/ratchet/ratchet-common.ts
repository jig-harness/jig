import { readFileSync } from "node:fs";
import { join } from "node:path";

export function record(v: unknown): Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : {};
}

/**
 * A file's text, or undefined when it does not exist in that tree: no such
 * file, or a path through a file rather than a directory.
 */
export function readable(tree: string, file: string): string | undefined {
  try {
    return readFileSync(join(tree, file), "utf8");
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return undefined;
    throw error;
  }
}

/** JSON with every object's keys sorted, so key order does not matter. */
export function canonical(value: unknown): string {
  return JSON.stringify(value ?? null, (_, v: unknown) =>
    typeof v === "object" && v !== null && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : v,
  );
}

/**
 * The names `Ratchet-Loosen: <name>: <reason>` trailers accept. The input is
 * trailer values as git parses them (the last paragraph of a message), one
 * per line; a value with no reason on its first line accepts nothing. A line
 * that begins with whitespace continues the value above it (git folds a long
 * trailer that way) and never states a name of its own.
 */
export function trailers(values: string): Set<string> {
  const out = new Set<string>();
  for (const line of values.split("\n")) {
    if (/^\s/.test(line)) continue;
    const m = /^([^\s:]+)[ \t]*:[ \t]*\S/.exec(line);
    if (m?.[1]) out.add(m[1]);
  }
  return out;
}
