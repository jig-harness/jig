// Scope: listing a directory of a worktree the way every walk must: by raw
// bytes. A name that is not valid UTF-8 would decode to U+FFFD and could hide
// beside a real entry of that spelling, so it refuses the walk instead.
import { isUtf8 } from "node:buffer";
import { readdirSync } from "node:fs";
import { errorName } from "./refusal.ts";

export type Listing =
  | { readonly ok: true; readonly names: string[] }
  | { readonly ok: false; readonly problem: string };

/** The entries of the directory `dir`, shown as `shown` in a reason. */
export function listDirectory(dir: string, shown: string): Listing {
  let raw: Buffer[];
  try {
    raw = readdirSync(dir, { encoding: "buffer" });
  } catch (error) {
    return {
      ok: false,
      problem: `cannot read ${shown} (${errorName(error)})`,
    };
  }
  const names: string[] = [];
  for (const name of raw) {
    if (!isUtf8(name))
      return {
        ok: false,
        problem: `has a name in ${shown} that is not valid UTF-8`,
      };
    names.push(name.toString("utf8"));
  }
  return { ok: true, names };
}
