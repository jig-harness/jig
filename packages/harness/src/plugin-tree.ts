// Scope: the digest of an agent plugin's whole tree, as the signed manifest
// locks it: every regular file below the root, in the byte order of its
// relative path, with the digest of its contents. A link, a pipe or any other
// entry is drift, so nothing in the tree can point outside it. The notes Claude
// Code keeps at the top of a plugin it uses belong to no release and are left out.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readRegularSync } from "./bounded.ts";
import { errorName, incompatible, ok, type Outcome } from "./refusal.ts";
import { type Checkpoint, checkPoint, Stopped } from "./time.ts";

/** What Claude Code writes at the top of a plugin's directory while it is in use. */
const BOOKKEEPING: readonly string[] = [".in_use", ".orphaned_at"];
/** No single file of a plugin is larger than this. */
const PLUGIN_FILE_BYTES = 64 << 20;

/** The tree's files by POSIX relative path, or the first entry that is neither a file nor a directory. */
function filesBelow(
  root: string,
  below: string,
  files: string[],
  checkpoint?: Checkpoint,
): string | undefined {
  checkPoint(checkpoint);
  for (const entry of readdirSync(join(root, below), { withFileTypes: true })) {
    checkPoint(checkpoint);
    const name = below === "" ? entry.name : `${below}/${entry.name}`;
    if (BOOKKEEPING.includes(name)) continue;
    const odd = entry.isDirectory()
      ? filesBelow(root, name, files, checkpoint)
      : entry.isFile()
        ? undefined
        : name;
    if (odd !== undefined) return odd;
    if (entry.isFile()) files.push(name);
  }
  return undefined;
}

export function pluginTreeDigest(
  root: string,
  checkpoint?: Checkpoint,
): Outcome<string> {
  try {
    checkPoint(checkpoint);
    if (!lstatSync(root).isDirectory())
      return incompatible(`the plugin root ${root} is not a directory`);
    const files: string[] = [];
    const odd = filesBelow(root, "", files, checkpoint);
    if (odd !== undefined)
      return incompatible(
        `the plugin at ${root} holds ${odd}, which is neither a file nor a directory`,
      );
    const hash = createHash("sha256");
    for (const name of files.sort((a, b) =>
      Buffer.compare(Buffer.from(a), Buffer.from(b)),
    )) {
      checkPoint(checkpoint);
      const read = readRegularSync(
        join(root, name),
        `the file ${name} of the plugin at ${root}`,
        PLUGIN_FILE_BYTES,
        false,
        checkpoint,
      );
      if (!read.ok) return incompatible(read.problem);
      const contents = createHash("sha256").update(read.bytes).digest("hex");
      hash.update(`${name}\0${contents}\n`);
    }
    return ok(`sha256:${hash.digest("hex")}`);
  } catch (error) {
    if (error instanceof Stopped) throw error;
    return incompatible(
      `the plugin at ${root} cannot be read (${errorName(error)})`,
    );
  }
}
