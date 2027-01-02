// Scope: `jig rollback`: returns to the set that the last upgrade kept on this
// machine, its plugin and dispatcher included, without a network. It is the
// only way to a lower release number: what it returns to was installed here
// before, and is held to its signed list once more before the switch.
import type { InstallPlace } from "./install.ts";
import { alone } from "./install.ts";
import { type Place, readInstalled } from "./installed.ts";
import {
  type InstallationRecord,
  type InstalledSet,
  parseRecord,
  recordPath,
  recordText,
} from "./record.ts";
import { declined, type Outcome, type Refusal, refuse } from "./refusal.ts";
import {
  type Changed,
  makeChange,
  recordBytes,
  recordWith,
} from "./switch/change.ts";
import { setProblem } from "./switch/stage.ts";
import { type Report, reported } from "./switch/report.ts";
import { keyIdOf } from "./trust/believe.ts";
import { countsProblem, readKnown } from "./trust/seen.ts";

export interface RollbackArguments {
  readonly json: boolean;
}

/** Why the kept set may not come back by what this machine knows of withdrawn keys and releases. */
function uncounted(
  before: InstallationRecord,
  { sequence, manifest: { digest } }: InstalledSet,
  key: string,
  { home, caller }: InstallPlace,
): Refusal | undefined {
  const known = readKnown(home, caller, before);
  if (!known.ok) return known;
  const signer = keyIdOf(key);
  if (!signer.ok) return signer;
  return known.value === undefined
    ? undefined
    : countsProblem(known.value, {
        sequence,
        digest,
        keyId: signer.value,
      });
}

/** Switches to the kept set when it is whole. */
function goBack(
  before: InstallationRecord,
  place: InstallPlace,
): Promise<Outcome<Changed>> {
  return alone(place, async () => {
    const beforeText = recordBytes(place.home);
    const now = parseRecord(beforeText ?? "");
    if (
      beforeText === undefined ||
      !now.ok ||
      recordText(now.value) !== recordText(before)
    )
      return refuse(
        "stale-revision",
        "the installation record changed meanwhile; run the rollback again",
      );
    const { kept } = before;
    if (kept === undefined)
      return refuse(
        "dependency-unavailable",
        `no earlier release is kept beside release ${before.sequence}`,
      );
    const key = kept.trustedKey ?? before.trustedKey;
    const problem =
      setProblem(kept, key, {
        caller: place.caller,
        platform: place.running.platform,
      }) ?? uncounted(before, kept, key, place);
    if (problem !== undefined)
      // The release in force has nothing to do with it.
      return declined(
        `the kept release ${kept.sequence} cannot return: ${problem.reason}`,
      );
    const next = parseRecord(
      recordText(
        recordWith(
          before,
          { ...kept, trustedKey: key },
          { left: before.sequence },
        ),
      ),
    );
    if (!next.ok) return next;
    return makeChange(place, {
      action: "back",
      before,
      beforeText,
      next: next.value,
      provide: () => ({ ok: true, value: undefined }),
      withdraw: () => undefined,
    });
  });
}

/** Runs `jig rollback`; its exit codes are those of `jig upgrade`. */
export async function rollbackMain(
  { json }: RollbackArguments,
  at: Place,
  place: InstallPlace,
): Promise<number> {
  const installed = readInstalled({
    ...at,
    recordPath: recordPath(place.home),
  });
  const report: Report = { action: "rollback", json };
  if (!installed.ok) return reported(report, installed);
  const before = installed.value.record;
  return reported({ ...report, before }, await goBack(before, place));
}
