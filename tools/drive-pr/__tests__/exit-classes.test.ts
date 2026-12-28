/**
 * drive-pr: exit-class mapping (`lib/status/exit-classes.ts`) and the drive's
 * own state-label writes (`lib/driver/state-labels.ts`). A `re-armable` stop
 * never projects `driving` before a drive launches and writes a running
 * ledger: the shared projection maps `re-armable` to `stale`, and a standalone
 * drive labels the stop `parked` so `jig:driving` is replaced instead of left
 * behind on the pull request.
 */
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import {
  type LabelSource,
  labelDrive,
} from "../../../packages/harness/src/skills/drive-pr/lib/driver/state-labels.ts";
import {
  driveStopClass,
  exitClass,
} from "../../../packages/harness/src/skills/drive-pr/lib/status/exit-classes.ts";
import {
  DRIVE_EXIT,
  type DriveExitName,
} from "../../../packages/harness/src/skills/drive-pr/lib/status/terminal-states.ts";
import { ok } from "../../../plugin/shared/outcome.ts";
import {
  type DoneExits,
  ledgerState,
} from "../../../plugin/shared/pr-labels/projection.ts";

const DONE_EXITS: DoneExits = {
  converged: DRIVE_EXIT.CONVERGED,
  takenOver: DRIVE_EXIT.TAKEN_OVER,
};

const REARMABLE_EXITS: readonly DriveExitName[] = [
  "NOT_SETTLED",
  "QUOTA_PARKED",
  "PASS_PERMISSION_REQUIRED",
];

const ACTIVE_OTHER_EXITS = new Set<DriveExitName>([
  "SINGLE_INSTANCE_LOCK",
  "DRIVE_HELD_BY_OTHER_WORKTREE",
  "TAKEN_OVER",
]);

const restore: Array<() => void> = [];
afterEach(() => {
  for (const r of restore.splice(0)) r();
});

function quiet() {
  const spy = spyOn(console, "error").mockImplementation(() => undefined);
  restore.push(() => spy.mockRestore());
}

describe("exit classes and drive stop labels", () => {
  it("never maps a re-armable exit to driving in either the ledger projection or the drive's stop label", () => {
    for (const name of REARMABLE_EXITS) {
      const code = DRIVE_EXIT[name];
      const canonical = exitClass(code);
      expect(canonical.class).toBe("re-armable");
      expect(ledgerState({ ...canonical, exit: code }, DONE_EXITS)).toEqual({
        state: "stale",
      });

      const stop = driveStopClass(code, false);
      expect(stop).toEqual({ class: "needs-person", exit: code });
      expect(ledgerState(stop, DONE_EXITS)).toEqual({ state: "parked" });
    }
  });

  it("reserves driving for exits backed by an active driver", () => {
    for (const name of Object.keys(DRIVE_EXIT) as DriveExitName[]) {
      const code = DRIVE_EXIT[name];
      const canonicalState = ledgerState(
        { ...exitClass(code), exit: code },
        DONE_EXITS,
      );
      const stopState = ledgerState(driveStopClass(code, false), DONE_EXITS);
      if (ACTIVE_OTHER_EXITS.has(name)) {
        expect(canonicalState).toEqual({ state: "driving" });
      } else {
        expect(canonicalState).not.toEqual({ state: "driving" });
        expect(stopState).not.toEqual({ state: "driving" });
      }
    }
  });

  it("replaces jig:driving with jig:parked on a re-armable stop and restores jig:driving once armed", async () => {
    quiet();
    for (const name of REARMABLE_EXITS) {
      let current = ["jig:driving"];
      const edits: Array<{
        add: readonly string[];
        remove: readonly string[];
      }> = [];
      const source: LabelSource = {
        settings: async () =>
          ok({
            slug: "example/project",
            config: { enabled: true, prefix: "jig:", onlyLabeled: false },
          }),
        forge: () => ({
          labels: async () => ok({ labels: [...current] }),
          edit: async (_pr, add, remove) => {
            edits.push({ add, remove });
            current = [
              ...current.filter((l) => !remove.includes(l)),
              ...add.filter((l) => !current.includes(l)),
            ];
            return ok(undefined);
          },
        }),
      };

      const stopped = await labelDrive(
        "7",
        {
          stopped: DRIVE_EXIT[name],
          byPerson: false,
          verifiedSha: "a".repeat(40),
        },
        source,
      );
      expect(stopped?.write).toEqual({
        outcome: "written",
        detail: "+jig:parked -jig:driving",
      });
      expect(current).toEqual(["jig:parked"]);

      const armed = await labelDrive("7", { armed: true }, source);
      expect(armed?.write).toEqual({
        outcome: "written",
        detail: "+jig:driving -jig:parked",
      });
      expect(current).toEqual(["jig:driving"]);
      expect(edits).toEqual([
        { add: ["jig:parked"], remove: ["jig:driving"] },
        { add: ["jig:driving"], remove: ["jig:parked"] },
      ]);
    }
  });
});
