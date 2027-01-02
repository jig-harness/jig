// Scope: the release sequence of the harness builds the hub installer signs.
// A build from another commit gets a higher sequence than every build before
// it under the same key, while the same commit keeps its sequence so building
// it again gives the same release. The state is kept privately beside the key.
import { lstatSync, readFileSync } from "node:fs";
import { isRecord } from "../../lib/record.ts";
import { ownedRegularFile, writeWhole } from "./commands.ts";
import { HubInstallError } from "./staging.ts";

const COMMIT = /^[0-9a-f]{40}$/;

/** Where the last sequence given to a build signed with `keyFile` is kept. */
export const releaseSequencePath = (keyFile: string): string =>
  `${keyFile}.sequence`;

interface LastRelease {
  readonly commit: string;
  readonly sequence: number;
}

function readLastRelease(path: string): LastRelease {
  const stat = lstatSync(path);
  const uid = process.getuid?.();
  if (uid === undefined || !ownedRegularFile(stat, uid, 0o600))
    throw new HubInstallError(
      `${path} must be a private regular file you own (mode 0600)`,
    );
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new HubInstallError(`${path} is not a release sequence`);
  }
  const commit = isRecord(parsed) ? parsed.commit : undefined;
  const sequence = isRecord(parsed) ? parsed.sequence : undefined;
  if (
    typeof commit !== "string" ||
    !COMMIT.test(commit) ||
    typeof sequence !== "number" ||
    !Number.isSafeInteger(sequence) ||
    sequence < 1
  )
    throw new HubInstallError(`${path} is not a release sequence`);
  return { commit, sequence };
}

function writeLastRelease(path: string, last: LastRelease): void {
  writeWhole(path, `${JSON.stringify(last)}\n`, { mode: 0o600 });
}

/**
 * The sequence for a harness build of `commit` signed with `keyFile`: the one
 * this commit was last given, or a number higher than every sequence before.
 * The hub installer's first build starts above the releases signed as 1 before
 * it kept a count, so those installations can be replaced.
 */
export function nextReleaseSequence(keyFile: string, commit: string): number {
  if (!COMMIT.test(commit))
    throw new HubInstallError("Expected a full Git commit ID");
  const path = releaseSequencePath(keyFile);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat === undefined) {
    const last = { commit, sequence: 2 };
    writeLastRelease(path, last);
    return last.sequence;
  }
  const before = readLastRelease(path);
  if (before.commit === commit) return before.sequence;
  const sequence = before.sequence + 1;
  if (!Number.isSafeInteger(sequence))
    throw new HubInstallError(
      `${path} holds the highest possible release sequence`,
    );
  const last = { commit, sequence };
  writeLastRelease(path, last);
  return sequence;
}
