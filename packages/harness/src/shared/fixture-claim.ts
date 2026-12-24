import { readFileSync, writeFileSync } from "node:fs";
import {
  encodeIdentity,
  isOwnIdentity,
  ownIdentity,
} from "../../../../plugin/shared/liveness.ts";

/**
 * Claims a pending fixture node for this process: the identity its claim
 * holds, written now or by an earlier call of this process (perhaps before
 * its start time settled); `null` when another process holds the claim.
 */
export function claimFixtureIdentity(file: string): string | null {
  const claim = file.replace(/\.json$/, ".claim");
  const identity = encodeIdentity(ownIdentity());
  try {
    writeFileSync(claim, identity, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const held = readFileSync(claim, "utf8");
    return isOwnIdentity(held) ? held : null;
  }
  return identity;
}
