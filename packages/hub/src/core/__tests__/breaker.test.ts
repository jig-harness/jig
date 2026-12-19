import { describe, expect, test } from "bun:test";
import {
  type BreakerRecord,
  type Moment,
  type ProbeClaim,
  grantProbe,
  heldRefusal,
  initialRecord,
  openOnExhaustedFailure,
  recoverRecord,
  settleProbe,
} from "../breaker.ts";
import type { KeyRegistration } from "../breaker-registry.ts";

const NOW = 1_765_900_000_000;
const registration: KeyRegistration = {
  key: "tracker-read",
  scopeId: "tracker-read-a",
  destination: "https://tracker.internal.example",
  safeCheck: true,
  backoff: { baseMs: 10_000, capMs: 80_000 },
  probeLeaseMs: 15_000,
};

function moment(nowMs = NOW, sample = 0): Moment {
  return { nowMs, sample: () => sample };
}

function openRecord(overrides: Partial<BreakerRecord> = {}): BreakerRecord {
  return {
    ...initialRecord("tracker-read", 3),
    state: "open",
    cause: "unreachable",
    heldSinceAtMs: NOW - 60_000,
    failures: 2,
    nextProbeAtMs: NOW - 1,
    probeGeneration: 5,
    ...overrides,
  };
}

function halfOpen() {
  const grant = grantProbe(openRecord(), registration, moment(), {
    owner: "owner-a",
    coordinatorFence: 7,
  });
  if (!grant.granted) throw new Error("the fixture probe must be granted");
  return { record: grant.record, claim: grant.claim };
}

describe("probe settlement", () => {
  test("a matching, timely success closes the hold", () => {
    const { record, claim } = halfOpen();
    expect(
      settleProbe(record, registration, moment(NOW + 1), claim, {
        kind: "success",
      }),
    ).toMatchObject({
      state: "closed",
      cause: null,
      failures: 0,
      probeGeneration: 6,
    });
  });

  const mismatches: readonly [string, (claim: ProbeClaim) => ProbeClaim][] = [
    ["key", (claim) => ({ ...claim, key: "other" })],
    [
      "recovery epoch",
      (claim) => ({ ...claim, recoveryEpoch: claim.recoveryEpoch - 1 }),
    ],
    [
      "probe generation",
      (claim) => ({ ...claim, probeGeneration: claim.probeGeneration - 1 }),
    ],
    ["owner", (claim) => ({ ...claim, owner: "owner-b" })],
    [
      "coordinator fence",
      (claim) => ({ ...claim, coordinatorFence: claim.coordinatorFence + 1 }),
    ],
  ];
  for (const [field, change] of mismatches)
    test(`a settlement with a different ${field} changes nothing`, () => {
      const { record, claim } = halfOpen();
      expect(
        settleProbe(record, registration, moment(NOW + 1), change(claim), {
          kind: "success",
        }),
      ).toBeNull();
    });

  test("a settlement at or after the permit's expiry changes nothing", () => {
    const { record, claim } = halfOpen();
    const expiresAtMs = record.probe?.expiresAtMs ?? 0;
    expect(
      settleProbe(record, registration, moment(expiresAtMs - 1), claim, {
        kind: "success",
      }),
    ).not.toBeNull();
    expect(
      settleProbe(record, registration, moment(expiresAtMs), claim, {
        kind: "success",
      }),
    ).toBeNull();
  });

  test("a settlement outside half-open changes nothing", () => {
    const { claim } = halfOpen();
    for (const record of [openRecord(), initialRecord("tracker-read", 3)])
      expect(
        settleProbe(record, registration, moment(), claim, { kind: "success" }),
      ).toBeNull();
  });

  test("a cancelled or failed probe keeps the prior trusted due time as a floor", () => {
    const { record, claim } = halfOpen();
    const prior = record.nextProbeAtMs ?? 0;
    // A wall clock stepped back during the probe would draw an earlier delay.
    const steppedBack = moment(NOW - 1_000_000);
    const cancelled = settleProbe(record, registration, steppedBack, claim, {
      kind: "cancelled",
    });
    expect(cancelled?.nextProbeAtMs).toBe(prior);
    const failed = settleProbe(record, registration, steppedBack, claim, {
      kind: "remote-failure",
      cause: "server-fault",
      floors: [],
    });
    expect(failed?.nextProbeAtMs).toBe(prior);
  });
});

describe("transitions", () => {
  test("an exhausted failure opens the hold only on the revision it was admitted under", () => {
    const closed = { ...initialRecord("tracker-read", 3), revision: 4 };
    const failure = { cause: "unreachable", floors: [] } as const;
    expect(
      openOnExhaustedFailure(closed, registration, moment(), {
        ...failure,
        admittedRevision: 4,
      })?.state,
    ).toBe("open");
    expect(
      openOnExhaustedFailure(closed, registration, moment(), {
        ...failure,
        admittedRevision: 3,
      }),
    ).toBeNull();
    expect(
      openOnExhaustedFailure(openRecord(), registration, moment(), {
        ...failure,
        admittedRevision: 0,
      }),
    ).toBeNull();
  });

  test("a probe is granted only on an open, due key", () => {
    const holder = { owner: "owner-a", coordinatorFence: 7 };
    const refusals = [
      grantProbe(
        initialRecord("tracker-read", 3),
        registration,
        moment(),
        holder,
      ),
      grantProbe(
        openRecord({ nextProbeAtMs: NOW + 1 }),
        registration,
        moment(),
        holder,
      ),
      grantProbe(
        openRecord({ nextProbeAtMs: null }),
        registration,
        moment(),
        holder,
      ),
    ].map((grant) => (grant.granted ? "granted" : grant.refusal));
    expect(refusals).toEqual([
      "probe-not-open",
      "probe-not-due",
      "probe-not-due",
    ]);
  });

  test("a generation counter at its limit never wraps: the key waits for an operator", () => {
    const grant = grantProbe(
      openRecord({ probeGeneration: Number.MAX_SAFE_INTEGER }),
      registration,
      moment(),
      {
        owner: "owner-a",
        coordinatorFence: 7,
      },
    );
    expect(grant.granted).toBe(false);
    expect(!grant.granted && grant.refusal).toBe("probe-generation-exhausted");
    expect(!grant.granted && grant.record?.state).toBe("operator");
  });

  test("a recovery epoch never moves back or stands still", () => {
    const record = openRecord();
    expect(recoverRecord(record, registration, moment(), 3)).toBeNull();
    expect(recoverRecord(record, registration, moment(), 2)).toBeNull();
    expect(recoverRecord(record, registration, moment(), 3.5)).toBeNull();
    expect(recoverRecord(record, registration, moment(), 4)).toMatchObject({
      recoveryEpoch: 4,
      probeGeneration: 5,
    });
  });

  test("a held key reports its wait, and an operator hold reports none", () => {
    expect(heldRefusal(initialRecord("tracker-read", 3), NOW)).toBeNull();
    expect(
      heldRefusal(openRecord({ nextProbeAtMs: NOW + 4_000 }), NOW),
    ).toEqual({ cause: "unreachable", waitMs: 4_000 });
    expect(
      heldRefusal(openRecord({ nextProbeAtMs: NOW - 4_000 }), NOW)?.waitMs,
    ).toBe(0);
    expect(
      heldRefusal(openRecord({ state: "operator", nextProbeAtMs: null }), NOW)
        ?.waitMs,
    ).toBeNull();
  });
});
