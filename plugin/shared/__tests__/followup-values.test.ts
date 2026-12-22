/**
 * The follow-up marker's tables (`records/followup-values.ts`) hold what its
 * writer writes and its reader reads: a person's run's markers carry the
 * fields the table says they carry and no other, a tick's marker as the
 * frozen dispatcher wrote it reads with every field the table lists for it,
 * and the reader takes every outcome the table lists for a run and no
 * outcome it does not.
 */
import { describe, expect, it } from "bun:test";
import {
  type Carried,
  FOLLOWUP_FIELDS,
  FOLLOWUP_OUTCOMES,
  FOLLOWUP_RUNS,
  type FollowupRun,
} from "../records/followup-values.ts";
import {
  FOLLOWUP_CLAIM,
  manualClaim,
  saysOf,
} from "../../../packages/harness/src/shared/records/followup-claims.ts";
import {
  type ClaimDraft,
  type ClaimRecord,
  claimBody,
  readClaim,
} from "../../../packages/harness/src/shared/records/forge-claims.ts";
import { tickClaim } from "./followup-marker-fixtures.ts";

const WRITER = { host: "sha256:0123456789abcdef" };
const RECORD = "20261101T120000Z-0123abcd";
const PR = 12;
const AT = "2026-11-01T12:00:00.000Z";

/** The fields the table says a run's markers carry: on every one, or on some. */
function carried(run: FollowupRun, how?: Carried): string[] {
  return Object.entries(FOLLOWUP_FIELDS)
    .filter(([, f]) => {
      const c = (f.carriedBy as Partial<Record<FollowupRun, Carried>>)[run];
      return c !== undefined && (how === undefined || c === how);
    })
    .map(([name]) => name)
    .sort();
}

/** A posted draft as the reader reads it back. */
function asRecord(draft: ClaimDraft): ClaimRecord {
  return {
    key: draft.key,
    at: AT,
    writer: WRITER,
    payload: draft.payload,
    legacy: false,
  };
}

const keys = (draft: ClaimDraft) => Object.keys(draft.payload).sort();

const reads = (draft: ClaimDraft, pr = PR) => {
  const read = readClaim(FOLLOWUP_CLAIM, claimBody(FOLLOWUP_CLAIM, draft), {
    repo: "o/r",
    number: pr,
  });
  return read?.ok === true;
};

describe("the follow-up marker's fields", () => {
  it("are those a person's run's markers carry, and no other", () => {
    const markers = [manualClaim(PR, WRITER), manualClaim(PR, WRITER, true)];
    const written = [...new Set(markers.flatMap(keys))].sort();
    expect(written).toEqual(carried("manual"));
    for (const marker of markers) {
      expect(
        carried("manual", "always").filter((k) => !keys(marker).includes(k)),
      ).toEqual([]);
      expect(marker.payload.run).toBe("manual");
    }
  });

  it("are those a tick's marker carries, each of them read from a marker that carries them all", () => {
    const full = {
      ...tickClaim(RECORD, { pr: PR, writer: WRITER }, "done"),
    };
    const payload = {
      ...full.payload,
      host: "sha256:feedfacecafe0001",
      owner: true,
      endedAt: AT,
      releaseTags: ["v1.2.3"],
      by: "agent",
      cause: "needs-person",
    };
    expect(Object.keys(payload).sort()).toEqual(carried("tick"));
    expect(reads({ ...full, payload })).toBe(true);
    const bare = tickClaim(RECORD, { pr: PR, writer: WRITER });
    expect(
      carried("tick", "always").filter((k) => !keys(bare).includes(k)),
    ).toEqual([]);
    expect(reads(bare)).toBe(true);
  });

  it("hold, on every marker the skill writes, a value of the type the table declares", () => {
    const typeOf = (value: unknown) =>
      Array.isArray(value)
        ? "array"
        : typeof value === "number" && Number.isInteger(value)
          ? "integer"
          : typeof value;
    for (const marker of [
      manualClaim(PR, WRITER),
      manualClaim(PR, WRITER, true),
    ])
      for (const [field, value] of Object.entries(marker.payload))
        expect(typeOf(value)).toBe(
          FOLLOWUP_FIELDS[field as keyof typeof FOLLOWUP_FIELDS].type,
        );
  });
});

describe("the follow-up marker's outcomes", () => {
  const bases: Record<FollowupRun, ClaimDraft> = {
    tick: tickClaim(RECORD, { pr: PR, writer: WRITER }),
    manual: manualClaim(PR, WRITER),
  };
  for (const run of Object.keys(FOLLOWUP_RUNS) as FollowupRun[]) {
    it(`are the only outcomes a ${run} marker's reader takes`, () => {
      const base = bases[run];
      const takes = (outcome: string) =>
        reads({ ...base, payload: { ...base.payload, outcome } });
      for (const outcome of Object.keys(FOLLOWUP_OUTCOMES[run]))
        expect({ outcome, reads: takes(outcome) }).toEqual({
          outcome,
          reads: true,
        });
      const others = Object.values(FOLLOWUP_OUTCOMES)
        .flatMap((o) => Object.keys(o))
        .filter((o) => !Object.hasOwn(FOLLOWUP_OUTCOMES[run], o));
      for (const outcome of [...others, "unknown"])
        expect({ outcome, reads: takes(outcome) }).toEqual({
          outcome,
          reads: false,
        });
    });
  }

  it("read as ended for every tick outcome, and for a manual run's done alone", () => {
    const ended = (draft: ClaimDraft) => saysOf(asRecord(draft), PR).ended;
    for (const outcome of Object.keys(FOLLOWUP_OUTCOMES.tick))
      expect(
        ended(tickClaim(RECORD, { pr: PR, writer: WRITER }, outcome as "done")),
      ).toBe(true);
    expect(ended(tickClaim(RECORD, { pr: PR, writer: WRITER }))).toBe(false);
    expect(ended(manualClaim(PR, WRITER, true))).toBe(true);
    expect(ended(manualClaim(PR, WRITER))).toBe(false);
  });
});
