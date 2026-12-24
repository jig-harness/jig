/**
 * The grace a claim gives a same-time attempt listed before its own marker
 * (`claim-token.ts`) runs from when its marker's post answered, so a marker
 * the tracker created late never spends it before the other attempt claims,
 * and the attempt listed first keeps reading until the later-listed one's
 * outcome record lands, however late its writes answer.
 */
import { expect, it } from "bun:test";
import type { Clock } from "../../clock.ts";
import { isoFromMs } from "../../time.ts";
import type { ClaimResult } from "../../../../packages/harness/src/shared/pickup/claim.ts";
import {
  type ClaimOutcome,
  claimMarkerBody,
  claimOutcomeBody,
  readClaimMarker,
} from "../../../../packages/harness/src/shared/pickup/claim-marker.ts";
import {
  CLAIM_LAPSE_MS,
  claimWithMarker,
  RECOVERY_DEADLINE_MS,
} from "../../../../packages/harness/src/shared/pickup/claim-token.ts";
import type { CommentFact } from "../../tracker/port.ts";

const FACTS = { session: "s", branch: "b", claimant: "factory" };

type Listing = (seen: {
  /** Which listing this is, from 1; the first is the read before the write. */
  read: number;
  /** Since the claim began. */
  elapsed: number;
  /** What this claim posted: its marker, then its outcome record. */
  posted: CommentFact[];
}) => CommentFact[];

const START = 1_800_000_000_000;
/** A trusted comment, created when the claim began unless `at` says otherwise. */
const comment = (id: string, body: string, at = START): CommentFact => ({
  id,
  body,
  createdAt: isoFromMs(at),
  trusted: true,
});

/** Another attempt's marker and the outcome it records, both of `at`. */
function otherAttempt(outcome: ClaimOutcome, at = START, attempt = "other") {
  const facts = { attempt, at: isoFromMs(at) };
  return {
    marker: comment(attempt, claimMarkerBody({ ...facts, ...FACTS }), at),
    recorded: comment(
      `${attempt}-outcome`,
      claimOutcomeBody({ ...facts, outcome }),
      at,
    ),
  };
}

/** Run one claim against what the tracker lists, on a clock its waits move. */
async function claimAgainst(
  listing: Listing,
  took: {
    markerPostMs?: number;
    writeMs?: number;
    revalidateMs?: number;
    outcomeMs?: number;
    createdAt?: number;
  } = {},
) {
  let now = START;
  const pass = async (ms = 0) => {
    now += ms;
  };
  const clock: Clock = { now: () => now, sleep: pass };
  const posted: CommentFact[] = [];
  let read = 0;
  const out = await claimWithMarker(
    {
      postComment: async (_key, body) => {
        const isMarker = readClaimMarker(body) !== null;
        await pass(isMarker ? took.markerPostMs : took.outcomeMs);
        posted.push(comment(`c${posted.length}`, body, took.createdAt));
      },
      issueComments: async () => {
        read++;
        const comments = listing({ read, elapsed: now - START, posted });
        return { uuid: "u", comments };
      },
      deleteComment: () => Promise.resolve(),
    },
    "#5",
    FACTS,
    async (): Promise<ClaimResult> => {
      await pass(took.writeMs);
      return {
        outcome: "claimed",
        issue: "#5",
        claimant: { id: "u", name: "factory" },
        state: "In Progress",
      };
    },
    clock,
    async () => {
      await pass(took.revalidateMs);
      return null;
    },
  );
  return { out, elapsed: now - START };
}

/**
 * This attempt's listing misses its own marker after the write until
 * `ownBackAt`, so it waits on the same-time attempt listed after it. That
 * attempt's `unresolved` record lands `recordedAt` after both markers were
 * created, or never when it is `null`.
 */
function waitOnLaterListed(
  recordedAt: number | null,
  { ownBackAt = 66_000, ...took } = {} as {
    ownBackAt?: number;
    markerPostMs?: number;
    writeMs?: number;
    revalidateMs?: number;
    outcomeMs?: number;
  },
) {
  const other = otherAttempt("unresolved");
  return claimAgainst(({ read, elapsed, posted }) => {
    // The read before the write lists its own marker alone.
    if (read === 1) return [...posted];
    const landed = recordedAt !== null && elapsed >= recordedAt;
    return [
      ...(elapsed >= ownBackAt ? posted : []),
      other.marker,
      ...(landed ? [other.recorded] : []),
    ];
  }, took);
}

const RECLAIMED = { outcome: "claimed", recovery: "reclaimed" };
const UNRESOLVED = { outcome: "stood_down", recovery: "unresolved" };

it("keeps the whole grace for a same-time attempt listed first when its own marker was created late", async () => {
  // The tracker creates this claim's marker half a recovery deadline after
  // the post was sent. The earlier-listed attempt has yet to make its claim;
  // it finds the item started, refuses and records `released`.
  const markerPostMs = RECOVERY_DEADLINE_MS / 2;
  const createdAt = START + markerPostMs;
  const other = otherAttempt("released", createdAt);
  const { out } = await claimAgainst(
    ({ read, posted: [own, ...rest] }) => [
      ...(read === 1 ? [] : [other.marker]),
      own as CommentFact,
      ...(read <= 3 ? [] : [other.recorded]),
      ...rest,
    ],
    { markerPostMs, createdAt },
  );
  expect(out).toMatchObject(RECLAIMED);
});

it("keeps reading until a same-time attempt whose marker post answered late yields", async () => {
  // That attempt's marker post answers one tracker write deadline (30
  // seconds) late, so its yield lands at 75 seconds. The wait must last until
  // then, or both stand down and the started item has no worker.
  const { out } = await waitOnLaterListed(30_000 + RECOVERY_DEADLINE_MS / 2);
  expect(out).toMatchObject(RECLAIMED);
});

it("keeps reading past the recovery deadline until a later-listed attempt's delayed outcome record lands", async () => {
  // That attempt's marker post answers 30 seconds late, it yields half a
  // recovery deadline later, and its `unresolved` record then takes 20
  // seconds: it lands at 95 seconds, past the 90-second deadline.
  const { out, elapsed } = await waitOnLaterListed(
    30_000 + RECOVERY_DEADLINE_MS / 2 + 20_000,
  );
  expect(elapsed).toBeGreaterThan(RECOVERY_DEADLINE_MS);
  expect(out).toMatchObject(RECLAIMED);
});

it("stands down unresolved once a later-listed attempt that never records has lapsed", async () => {
  const { out, elapsed } = await waitOnLaterListed(null);
  expect(elapsed).toBeGreaterThanOrEqual(CLAIM_LAPSE_MS);
  expect(elapsed).toBeLessThan(CLAIM_LAPSE_MS + 10_000);
  expect(out).toMatchObject(UNRESOLVED);
});

// Once its own marker lapsed, a new claim with the same identity may hold the
// item (a person reset it), and nothing on the item tells the two apart.
it("never reclaims on a record that lands after its own marker lapsed, however late its writes answered", async () => {
  // Recovery starts 90 seconds after the marker was posted, so a bound
  // counted from there would still accept this record.
  const { out, elapsed } = await waitOnLaterListed(CLAIM_LAPSE_MS + 5_000, {
    markerPostMs: 30_000,
    writeMs: 60_000,
    ownBackAt: 120_000,
  });
  expect(out).toMatchObject(UNRESOLVED);
  expect(elapsed).toBeLessThan(CLAIM_LAPSE_MS + 5_000);
});

it("never reclaims when the item's re-read ends after its own marker lapsed", async () => {
  const { out } = await waitOnLaterListed(CLAIM_LAPSE_MS - 20_000, {
    markerPostMs: 30_000,
    writeMs: 60_000,
    ownBackAt: 120_000,
    revalidateMs: 25_000,
  });
  expect(out).toMatchObject(UNRESOLVED);
});

it("never reclaims when its outcome record could land after its own marker lapsed", async () => {
  // Decided about 20 seconds before the lapse, recorded 5 seconds after it.
  const { out } = await waitOnLaterListed(CLAIM_LAPSE_MS - 20_000, {
    outcomeMs: 25_000,
  });
  expect(out).toMatchObject(UNRESOLVED);
});

it("still reclaims late in the wait when a full write deadline is left to record it", async () => {
  const { out, elapsed } = await waitOnLaterListed(CLAIM_LAPSE_MS - 40_000, {
    outcomeMs: 30_000,
  });
  expect(out).toMatchObject(RECLAIMED);
  expect(elapsed).toBeLessThan(CLAIM_LAPSE_MS);
});

it("never reclaims when its own writes outlasted its marker", async () => {
  // Created a second earlier: no tie, so this claim does not yield to it.
  const other = otherAttempt("released", START - 1_000);
  const { out } = await claimAgainst(
    ({ read, posted }) =>
      read === 1
        ? [...posted]
        : [other.marker, ...posted, ...(read > 2 ? [other.recorded] : [])],
    { writeMs: CLAIM_LAPSE_MS + 1_000 },
  );
  expect(out).toMatchObject(UNRESOLVED);
});

/** One claim whose writes took `writeMs`; a later claim's comments then list after its own marker. */
const outlastedBy = (later: CommentFact[], writeMs = CLAIM_LAPSE_MS + 60_000) =>
  claimAgainst(
    ({ read, posted }) => (read === 1 ? [...posted] : [...posted, ...later]),
    { writeMs },
  );
const TAKEN_AT = START + CLAIM_LAPSE_MS + 30_000;

it("stands down when its writes outlasted its marker and a later claim holds the item", async () => {
  const { marker } = otherAttempt("released", TAKEN_AT);
  const { out } = await outlastedBy([marker]);
  expect(out).toMatchObject(UNRESOLVED);
});

it("stands down as held when that later claim recorded that it claimed the item", async () => {
  const { marker, recorded } = otherAttempt("claimed", TAKEN_AT);
  const { out } = await outlastedBy([marker, recorded]);
  expect(out).toMatchObject({ outcome: "stood_down", recovery: "held" });
});

it("still claims when its writes outlasted its marker and no later marker holds", async () => {
  const { marker, recorded } = otherAttempt("released", TAKEN_AT);
  for (const later of [[], [marker, recorded]]) {
    const { out } = await outlastedBy(later);
    expect(out).toMatchObject({
      outcome: "claimed",
      marker: { posted: true, confirmed: true },
    });
    expect(out.recovery).toBeUndefined();
  }
});

it("still claims over a later marker while its own marker holds", async () => {
  const { marker } = otherAttempt("released", START + 30_000);
  const { out } = await outlastedBy([marker], 60_000);
  expect(out).toMatchObject({ outcome: "claimed" });
  expect(out.recovery).toBeUndefined();
});

it("stands down as held when an earlier marker also still holds and the later claim recorded that it claimed the item", async () => {
  // Created a second earlier: no tie, and it never records an outcome.
  const before = otherAttempt("unresolved", START - 1_000, "before");
  const { marker, recorded } = otherAttempt("claimed", TAKEN_AT);
  const { out } = await claimAgainst(
    ({ read, posted }) =>
      read === 1 ? [...posted] : [before.marker, ...posted, marker, recorded],
    { writeMs: CLAIM_LAPSE_MS + 60_000 },
  );
  expect(out).toMatchObject({ outcome: "stood_down", recovery: "held" });
});

it("stands down as held when its own marker is gone and the later claim recorded that it claimed the item", async () => {
  const { marker, recorded } = otherAttempt("claimed", TAKEN_AT);
  const { out } = await claimAgainst(
    ({ read, posted }) => (read === 1 ? [...posted] : [marker, recorded]),
    { writeMs: CLAIM_LAPSE_MS + 60_000 },
  );
  expect(out).toMatchObject({ outcome: "stood_down", recovery: "held" });
});
