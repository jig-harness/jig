/**
 * A parked ledger's class (`HITL_PARKED`), read beside its pull request's
 * mergeability: answered, waiting on a circuit park, or waiting on an
 * ordinary park, conflicting with its base or not.
 */
import { DRIVE_EXIT } from "../../../skills/drive-pr/scripts/lib/status/terminal-states.ts";
import { isCircuitPark } from "./circuit-parks.ts";
import { conflictPair, readFacts } from "./ledger-facts.ts";
import { undecided } from "./ledger-undecided.ts";
import type { Classified, PrFacts } from "./ledgers.ts";
import { answeredParkClass, type ParkReading } from "./park-reading.ts";

const short = (sha: string) => sha.slice(0, 7);

/** A parked ledger's class: `unplaced` while its answers do not read. */
export function parkClass(
  park: ParkReading | undefined,
  forge: PrFacts,
): Classified {
  if (park === undefined || "unreadable" in park)
    return {
      class: "unplaced",
      why: `stopped ${DRIVE_EXIT.HITL_PARKED} (parked), and the answers to ${park === undefined ? "its parks" : park.unreadable} could not be read`,
    };
  if (park.waiting.length === 0) return answeredParkClass(park);
  if (park.circuitStop !== undefined) return answeredParkClass(park);
  const disputes = park.disputed ?? [];
  const waiting = `waiting on ${park.waiting.join(", ")}${disputes.length === 0 ? "" : `; disputed answers to ${disputes.join(", ")}`}`;
  const circuit = waitingCircuitPark(park);
  if (circuit !== null) return circuitParkClass(circuit, waiting, forge);
  return (
    parkConflictClass(waiting, forge) ?? {
      class: "parked",
      why: `stopped ${DRIVE_EXIT.HITL_PARKED} (parked), ${waiting}: a person answers`,
    }
  );
}

/** The unanswered circuit park a parked ledger waits on, or `null`. */
function waitingCircuitPark(
  park: Exclude<ParkReading, { unreadable: string }>,
): string | null {
  const keys =
    park.parks?.map((p) => p.key) ??
    park.waiting.map((w) => w.slice(w.indexOf(" ") + 1));
  return keys.find(isCircuitPark) ?? null;
}

/**
 * A park that waits on a circuit park: `parked`, whether or not its pull
 * request conflicts with its base. The park asks a person whether to drive
 * the pull request on at all: at the round ceiling a re-arm parks again
 * before any pass, conflict repair included, and past a divergence stop
 * more rounds are the very thing the person is asked about. The conflict
 * is settled once a person answers.
 */
function circuitParkClass(
  key: string,
  waiting: string,
  forge: PrFacts,
): Classified {
  const conflict =
    forge.mergeable === "CONFLICTING"
      ? `; its pull request conflicts with its base, which the drive settles once the ${key} park is answered`
      : "";
  return {
    class: "parked",
    why: `stopped ${DRIVE_EXIT.HITL_PARKED} (parked), ${waiting}: a person answers the ${key} park, and nothing re-drives it before then${conflict}`,
  };
}

/**
 * A park whose pull request conflicts with its base: `stale`, once for its
 * head, so the drive merges the base if repair succeeds, then parks. A move
 * of its base alone is no new change: a re-drive that leaves it parked at
 * the same head is a person's until its head moves. `unplaced` while its
 * head cannot be told; `null` while the forge does not report it
 * conflicting, mergeability still computing included, so the park stands.
 */
function parkConflictClass(waiting: string, forge: PrFacts): Classified | null {
  if (forge.mergeable !== "CONFLICTING") return null;
  const facts = readFacts(forge);
  if ("unread" in facts)
    return undecided(
      `stopped ${DRIVE_EXIT.HITL_PARKED} (parked), ${waiting}, and conflicting with its base, but ${facts.unread}, so the change a re-drive would act on cannot be told`,
    );
  const cause = `parked ${waiting}, and conflicting with its base`;
  // The pair of heads it conflicts at counts as re-driven too, so a re-drive that stops `9` there is a person's, as a stop on a conflict is.
  const pair = conflictPair(forge);
  if ("unread" in pair)
    return undecided(
      `stopped ${DRIVE_EXIT.HITL_PARKED} (${cause}), but ${pair.unread}, so the change a re-drive would act on cannot be told`,
    );
  return {
    class: "stale",
    why: `${cause}: re-drive on any account, once for head ${short(facts.head)}`,
    stale: {
      cause,
      change: `head ${facts.head}, parked on a conflict`,
      conflictStop: true,
      earlier: [`head ${pair.facts.head}, base ${pair.base.oid}`],
    },
  };
}
